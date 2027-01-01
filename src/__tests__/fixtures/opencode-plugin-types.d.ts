// Test-only ambient types for the @opencode/plugin import in plugin/opencode.ts.
// The vitest alias in vitest.config.ts maps the import to opencode-plugin.ts at runtime.
declare module "@opencode/plugin" {
  export interface PluginContext {
    mcp: {
      transform(
        callback: (editor: { set(name: string, config: unknown): void }) => void,
      ): Promise<unknown>;
    };
    skill: {
      transform(
        callback: (editor: {
          add(skill: {
            id: string;
            name: string;
            description?: string;
            path: string;
            content: string;
          }): void;
        }) => void,
      ): Promise<unknown>;
    };
  }

  export const Plugin: {
    define(plugin: {
      id: string;
      setup: (context: PluginContext) => Promise<void> | void;
    }): {
      id: string;
      setup: (context: PluginContext) => Promise<void> | void;
    };
  };

  export const Skill: {
    ID: { make(value: string): string };
    Name: { make(value: string): string };
    Info: { fields: { path: { make(value: string): string } } };
  };
}
