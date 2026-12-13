declare module '*.pug' { const template: (locals?: Record<string, any>) => string; export default template; }
declare module '@server/browser/rich-editor.js' { export const RichEditor: any; }
declare module '@server/public/template-runtime.js' { export const TemplateRuntime: any; }
declare module '@server/public/template-editor.js' { export const TemplateEditor: any; }
declare module '@server/public/server-region.js' {
 export const hostedServers: Readonly<Record<"us" | "eu", string>>;
}
declare module '@server/browser/image-sources.js' {
 export class ImageSources {
  constructor(markdown: string, parsed: unknown[]);
  sources: Map<string, string | null>;
  rewrite(replacements: Map<string, string>): string;
 }
}
