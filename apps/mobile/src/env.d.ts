declare module '*.pug' { const template: (locals?: Record<string, any>) => string; export default template; }
declare module '@server/browser/rich-editor.js' { export const RichEditor: any; }
declare module '@server/public/template-runtime.js' { export const TemplateRuntime: any; }
declare module '@server/public/template-editor.js' { export const TemplateEditor: any; }
declare module '@server/public/server-region.js' {
 export class ServerRegion {
  constructor(form: HTMLElement);
  set(origin: string): void;
  get value(): string;
  set disabled(disabled: boolean);
 }
}
