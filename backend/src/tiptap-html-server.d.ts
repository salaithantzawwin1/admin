declare module "@tiptap/html/server" {
  export function generateHTML(doc: any, extensions: any[]): string;
  export function generateJSON(html: string, extensions: any[]): any;
}