import { StarterKit } from '@tiptap/starter-kit';
import { TableKit } from '@tiptap/extension-table';
import { Image } from '@tiptap/extension-image';

const UUID_RE = /\/api\/attachments\/([0-9a-fA-F-]{36})\/download/;

/**
 * Image node that stores only an attachment id. No URL, ticket or Base64 is
 * ever persisted; the src is rebuilt from the id at render time.
 */
export const AttachmentImage = Image.extend({
  name: 'image',
  addAttributes() {
    return {
      attachmentId: { default: null },
      alt: { default: null },
    };
  },
  renderHTML({ HTMLAttributes }) {
    const id = HTMLAttributes.attachmentId;
    return ['img', { src: `/api/attachments/${id}/download`, alt: HTMLAttributes.alt || '' }];
  },
  parseHTML() {
    return [
      {
        tag: 'img[src]',
        getAttrs: (el: any) => {
          const m = UUID_RE.exec(el.getAttribute('src') || '');
          return { attachmentId: m ? m[1] : null, alt: el.getAttribute('alt') };
        },
      },
    ];
  },
});

/**
 * Single extension list shared (as a copy) with the frontend. Keep in sync:
 * backend is canonical; CI hash-checks node/mark/attribute names.
 */
export function createExtensions() {
  return [
    StarterKit.configure({
      link: {
        protocols: ['https', 'http'],
        validate: (url: string) => /^https?:\/\//i.test(url),
      },
    }),
    TableKit,
    AttachmentImage,
  ];
}

export { StarterKit, TableKit };