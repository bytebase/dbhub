import { Plugin, Skill } from "@opencode/plugin";
import { readOpenCodePluginData } from "./opencode-data.js";

export default Plugin.define({
  id: "dbhub",
  async setup(ctx) {
    const data = readOpenCodePluginData();
    await ctx.mcp.transform((editor) => {
      editor.set("dbhub", data.mcp);
    });
    await ctx.skill.transform((editor) => {
      for (const skill of data.skills) {
        editor.add({
          id: Skill.ID.make(skill.id),
          name: Skill.Name.make(skill.name),
          description: skill.description,
          path: Skill.Info.fields.path.make(skill.path),
          content: skill.content,
        });
      }
    });
  },
});
