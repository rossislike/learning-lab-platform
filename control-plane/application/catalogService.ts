import { generateSortableId } from "../domain/ids.ts";
import { areaSeedData, scenarioSeedData } from "../domain/scenarioSeedData.ts";
import type { AreaRecord, LabRecord } from "../domain/types.ts";
import type { Clock, ControlPlaneRepository, EventPublisher } from "../ports/repository.ts";
import { requireOperator, type AccessConfig, type RequestContext } from "./access.ts";

export function createCatalogService({
  repo,
  clock,
  config,
  publisher,
}: {
  repo: ControlPlaneRepository;
  clock: Clock;
  config: AccessConfig;
  publisher?: EventPublisher;
}) {
  async function seedCatalogInternal(): Promise<string[]> {
    const timestamp = clock.now();
    const ids: string[] = [];

    for (const area of areaSeedData) {
      await repo.upsertArea({
        slug: area.slug,
        title: area.title,
        summary: area.summary,
        displayOrder: area.displayOrder,
        updatedAt: timestamp,
        createdAt: timestamp,
      });
    }

    const seededSlugs = new Set<string>();
    for (const scenario of scenarioSeedData) {
      seededSlugs.add(scenario.slug);
      const saved = await repo.upsertLabBySlug({
        ...scenario,
        tags: [...scenario.tags],
        tabs: [...scenario.tabs],
        steps: scenario.steps.map((step) => ({ ...step })),
        updatedAt: timestamp,
        newLabId: generateSortableId(timestamp),
        timestamp,
      });
      ids.push(saved._id);
    }

    const all = await repo.listAllLabs();
    for (const lab of all) {
      if (!seededSlugs.has(lab.slug) && lab.status !== "archived") {
        await repo.archiveLab(lab._id, timestamp);
      }
    }

    await publisher?.publish([{ channel: "/default/public/catalog", kind: "catalog", timestamp }]);
    return ids;
  }

  return {
    async listAreas(): Promise<AreaRecord[]> {
      const areas = await repo.listAreas();
      return areas.sort((a, b) => a.displayOrder - b.displayOrder || a.slug.localeCompare(b.slug));
    },

    async getAreaBySlug(slug: string): Promise<AreaRecord | null> {
      return await repo.getAreaBySlug(slug);
    },

    async listLabs(): Promise<LabRecord[]> {
      return await repo.listActiveLabs();
    },

    async listLabsByArea(area: string): Promise<LabRecord[]> {
      const labs = await repo.listActiveLabsByArea(area);
      return labs.sort(
        (a, b) => (a.displayOrder ?? 999) - (b.displayOrder ?? 999) || a.title.localeCompare(b.title),
      );
    },

    async getLabBySlug(slug: string): Promise<LabRecord | null> {
      return await repo.getLabBySlug(slug);
    },

    async getLab(labId: string): Promise<LabRecord | null> {
      return await repo.getLabById(labId);
    },

    async seedScenarios(ctx: RequestContext): Promise<string[]> {
      await requireOperator(repo, ctx, config);
      return await seedCatalogInternal();
    },

    seedCatalogInternal,
  };
}
