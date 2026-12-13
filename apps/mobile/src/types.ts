export type Content = { version: number; type: string; text?: string; markdown?: string; language?: string; variables?: Record<string, any>; assets?: string[] };
export type Snippet = { id: string; record_key: string; title: string; trigger: string; effective_trigger?: string; abbreviation_collision?: boolean; revision: number; content: Content };
export type Library = { _id: string; name: string; editor_revision: number; shared: boolean; audience: string; permissions: { read: boolean; edit: boolean }; records: Snippet[] };
export type State = { mobile_bridge_version?: number; generation: string; libraries: Library[]; pending: number; conflicts: any[]; draft?: any; purged_operation?: string; last_failure?: string };
export type Tokens = { access_token: string; refresh_token: string; expires_in: number; obtained_at: number; account: string; user: string; device: string; replaced_device?: string };
