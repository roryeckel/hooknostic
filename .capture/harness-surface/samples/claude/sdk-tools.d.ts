// Sample for scripts/harness-surface.test.mjs: the shape of Claude Code's
// sdk-tools.d.ts (json-schema-to-typescript output), cut down to two tools.
export type ToolInputSchemas = BashInput | FileEditInput;

export interface BashInput {
  command: string;
  timeout?: number;
  run_in_background?: boolean;
}

export interface FileEditInput {
  file_path: string;
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

export interface BashOutput {
  stdout: string;
}
