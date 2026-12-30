// Runtime stand-in for @opencode/plugin when unit-testing plugin/opencode.ts.
// Mirrors the identity helpers the plugin uses; real types live in opencode-plugin-types.d.ts.
export const Plugin = {
  define<T>(plugin: T): T {
    return plugin;
  },
};

export const Skill = {
  ID: { make: (value: string) => value },
  Name: { make: (value: string) => value },
  Info: { fields: { path: { make: (value: string) => value } } },
};
