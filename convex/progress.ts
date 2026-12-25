import { query } from "./_generated/server";
import { v } from "convex/values";
import { learnerOwnerKey } from "./access";

export const list = query({
  args: {},
  handler: async (ctx) => {
    const ownerKey = await learnerOwnerKey(ctx);
    if (ownerKey === null) return await ctx.db.query("progressRecords").order("desc").take(200);
    return await ctx.db
      .query("progressRecords")
      .withIndex("by_session_owner", (q) => q.eq("sessionOwnerKey", ownerKey))
      .order("desc")
      .take(200);
  },
});

/**
 * Scenarios the viewer has completed at least once (the catalog's check
 * marks): one index lookup per scenario, so no completion drops out behind a
 * long history and the cost is bounded by the size of the catalog.
 */
export const completedLabs = query({
  args: {},
  handler: async (ctx) => {
    const ownerKey = await learnerOwnerKey(ctx);
    const completed = await Promise.all(
      (await ctx.db.query("labs").collect()).map(async ({ _id: labId }) => {
        const records = ctx.db.query("progressRecords");
        const record =
          ownerKey === null
            ? await records.withIndex("by_lab_completed", (q) => q.eq("labId", labId).gt("completedAt", 0)).first()
            : await records
                .withIndex("by_owner_lab_completed", (q) =>
                  q.eq("sessionOwnerKey", ownerKey).eq("labId", labId).gt("completedAt", 0)
                )
                .first();
        return record ? [labId] : [];
      })
    );
    return completed.flat();
  },
});

export const listForLab = query({
  args: { labId: v.id("labs") },
  handler: async (ctx, args) => {
    const ownerKey = await learnerOwnerKey(ctx);
    const records = await ctx.db
      .query("progressRecords")
      .withIndex("by_lab", (q) => q.eq("labId", args.labId))
      .order("desc")
      .take(100);
    return ownerKey === null ? records : records.filter((record) => record.sessionOwnerKey === ownerKey);
  },
});
