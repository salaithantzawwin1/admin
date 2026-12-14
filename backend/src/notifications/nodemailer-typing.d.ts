// P3-4: nodemailer is loaded dynamically (see email-transport.ts) so the
// app and test suite run even before `npm install` adds the package.
// This declaration keeps `tsc` happy without a hard dependency on the
// @types/nodemailer package being present in every environment.
declare module 'nodemailer' {
  const nodemailer: {
    createTransport: (options: Record<string, unknown>) => {
      sendMail: (mail: { from?: string; to: string; subject: string; text: string }) => Promise<unknown>;
    };
  };
  export = nodemailer;
}
