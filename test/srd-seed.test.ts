import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { seed } from "./helpers";

// Applies seed/srd/*.sql (the SRD 5.2.1 data for the 0003 tables) to the local D1,
// the same files an owner runs with `wrangler d1 execute --file`.
async function applySeeds() {
	for (const file of env.TEST_SRD_SEEDS) {
		const statements = file.queries.map((q) => env.DB.prepare(q));
		for (let i = 0; i < statements.length; i += 100) {
			await env.DB.batch(statements.slice(i, i + 100));
		}
	}
}

const count = async (table: string) =>
	(await env.DB.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).first<{ n: number }>())!.n;

const SEEDED: Record<string, number> = {
	Source: 1,
	Ability: 6,
	Skill: 18,
	DamageType: 13,
	Condition: 15,
	CreatureSize: 6,
	CreatureType: 14,
	ChallengeRating: 34,
	CharacterLevel: 20,
	Rarity: 6,
	ItemCategory: 9,
	Equipment: 182,
	Weapon: 38,
	Armor: 13,
	Class: 12,
	Subclass: 12,
	ClassFeature: 232,
	Spell: 339,
	Feat: 17,
	Species: 9,
	Background: 4,
	Poison: 14,
	Monster: 342,
};

describe("SRD seed data", () => {
	beforeAll(async () => {
		await seed(); // Items 1–4, including "Bag of Holding" for the backfill
		await applySeeds();
	});

	it("loads every seed file in order", () => {
		expect(env.TEST_SRD_SEEDS.map((f) => f.name)).toEqual([
			"01-reference.sql",
			"02-equipment.sql",
			"03-classes.sql",
			"04-spells.sql",
			"05-origins.sql",
			"06-monsters.sql",
			"07-items-backfill.sql",
		]);
	});

	it("fills the tables with the SRD 5.2.1 rows", async () => {
		for (const [table, n] of Object.entries(SEEDED)) {
			expect({ table, n: await count(table) }).toEqual({ table, n });
		}
	});

	it("leaves no foreign key dangling", async () => {
		const { results } = await env.DB.prepare("PRAGMA foreign_key_check").all();
		expect(results).toEqual([]);
	});

	it("is idempotent: applying the seeds again changes no row count", async () => {
		const before = Object.fromEntries(await Promise.all(Object.keys(SEEDED).map(async (t) => [t, await count(t)])));
		const monsterActions = await count("MonsterAction");
		await applySeeds();
		for (const table of Object.keys(SEEDED)) expect(await count(table)).toBe(before[table]);
		expect(await count("MonsterAction")).toBe(monsterActions);
	});

	it("backfills a matching Item row and leaves the others alone", async () => {
		const bag = await env.DB
			.prepare(
				`SELECT i.itemSlug, r.rarityName, c.categoryName, i.itemRequiresAttunement, i.itemCost
				   FROM Item i JOIN Rarity r USING (rarityID) JOIN ItemCategory c USING (categoryID)
				  WHERE i.itemID = 1`
			)
			.first();
		expect(bag).toEqual({
			itemSlug: "bag-of-holding",
			rarityName: "Uncommon",
			categoryName: "Wondrous Item",
			itemRequiresAttunement: 0,
			itemCost: 500, // Market data is untouched
		});
		const other = await env.DB.prepare("SELECT itemSlug, rarityID FROM Item WHERE itemID = 3").first();
		expect(other).toEqual({ itemSlug: null, rarityID: null });
	});

	// The source dataset lacks the Octopus; dnd-app adds it from the SRD text.
	it("has the Octopus with its whole stat block", async () => {
		const monster = await env.DB
			.prepare(
				`SELECT m.monsterID, v.monsterName, v.creatureTypeName, v.monsterSizes, m.monsterAlignment, v.crLabel, v.xp,
				        m.monsterAc, m.monsterHpAvg, m.monsterHpDiceCount, m.monsterHpDiceSides, m.monsterHpBonus,
				        m.monsterStr, m.monsterDex, m.monsterCon, m.monsterInt, m.monsterWis, m.monsterCha,
				        m.monsterPassivePerception, m.monsterLanguages
				   FROM MonsterListView v JOIN Monster m ON m.monsterID = v.monsterID
				  WHERE v.monsterSlug = 'octopus'`
			)
			.first<Record<string, unknown>>();
		const { monsterID, ...stats } = monster!;
		expect(stats).toEqual({
			monsterName: "Octopus",
			creatureTypeName: "Beast",
			monsterSizes: "Small",
			monsterAlignment: "Unaligned",
			crLabel: "0",
			xp: 10,
			monsterAc: 12,
			monsterHpAvg: 3,
			monsterHpDiceCount: 1,
			monsterHpDiceSides: 6,
			monsterHpBonus: 0,
			monsterStr: 4,
			monsterDex: 15,
			monsterCon: 11,
			monsterInt: 3,
			monsterWis: 10,
			monsterCha: 4,
			monsterPassivePerception: 12,
			monsterLanguages: "None",
		});

		const rows = async (sql: string) => (await env.DB.prepare(sql).bind(monsterID).all()).results;
		expect(await rows("SELECT speedMode, speedFt FROM MonsterSpeed WHERE monsterID = ? ORDER BY speedFt")).toEqual([
			{ speedMode: "walk", speedFt: 5 },
			{ speedMode: "swim", speedFt: 30 },
		]);
		expect(
			await rows("SELECT skillSlug, skillBonus FROM MonsterSkill JOIN Skill USING (skillID) WHERE monsterID = ? ORDER BY skillSlug")
		).toEqual([
			{ skillSlug: "perception", skillBonus: 2 },
			{ skillSlug: "stealth", skillBonus: 6 },
		]);
		expect(await rows("SELECT senseKind, senseRangeFt FROM MonsterSense WHERE monsterID = ?")).toEqual([
			{ senseKind: "darkvision", senseRangeFt: 30 },
		]);
		expect(
			await rows(
				`SELECT actionSection, actionName, actionUsage, attackBonus, attackReachFt, actionDescription
				   FROM MonsterAction WHERE monsterID = ? ORDER BY monsterActionID`
			)
		).toEqual([
			{
				actionSection: "trait",
				actionName: "Compression",
				actionUsage: null,
				attackBonus: null,
				attackReachFt: null,
				actionDescription:
					"The octopus can move through a space as narrow as 1 inch without expending extra movement to do so.",
			},
			{
				actionSection: "trait",
				actionName: "Water Breathing",
				actionUsage: null,
				attackBonus: null,
				attackReachFt: null,
				actionDescription: "The octopus can breathe only underwater.",
			},
			{
				actionSection: "action",
				actionName: "Tentacles",
				actionUsage: null,
				attackBonus: 4,
				attackReachFt: 5,
				actionDescription: "Melee Attack Roll: +4, reach 5 ft. Hit: 1 Bludgeoning damage.",
			},
			{
				actionSection: "reaction",
				actionName: "Ink Cloud",
				actionUsage: "1/Day",
				attackBonus: null,
				attackReachFt: null,
				actionDescription: expect.stringMatching(/^Trigger: A creature ends its turn within 5 feet .* disperses the ink\.$/),
			},
		]);
	});

	// dnd-app corrects the source dataset here: one row per armor category, no longsword for the rogue.
	it("has the class proficiencies of the SRD text", async () => {
		const proficiencies = async (classSlug: string, kind: string) =>
			(
				await env.DB
					.prepare(
						`SELECT proficiencyText AS text, grantedOnMulticlass AS multiclass
						   FROM ClassProficiency JOIN Class USING (classID)
						  WHERE classSlug = ? AND proficiencyKind = ? ORDER BY classProficiencyID`
					)
					.bind(classSlug, kind)
					.all<{ text: string; multiclass: number }>()
			).results.map((r) => `${r.text} ${r.multiclass}`);

		for (const classSlug of ["fighter", "paladin"]) {
			expect(await proficiencies(classSlug, "armor")).toEqual(["Light Armor 1", "Medium Armor 1", "Heavy Armor 0", "Shields 1"]);
		}
		expect(await proficiencies("rogue", "weapon")).toEqual([
			"Simple Weapons 0",
			"Rapiers 0",
			"Scimitars 0",
			"Shortswords 0",
			"Whips 0",
			"Hand crossbows 0",
		]);
		expect(await proficiencies("rogue", "tool")).toEqual(["Thieves' Tools 1"]);
		expect(await proficiencies("monk", "weapon")).toEqual(["Simple Weapons 0", "Scimitars 0", "Shortswords 0", "Hand crossbows 0"]);
		expect(await proficiencies("monk", "tool")).toEqual([]);
	});

	it("serves the read views", async () => {
		const monster = await env.DB
			.prepare("SELECT monsterName, creatureTypeName, crLabel, xp, monsterSizes FROM MonsterListView WHERE monsterSlug = 'assassin'")
			.first();
		expect(monster).toEqual({ monsterName: "Assassin", creatureTypeName: "Humanoid", crLabel: "8", xp: 3900, monsterSizes: expect.stringMatching(/Small|Medium/) });
		const spell = await env.DB.prepare("SELECT spellLevel, schoolName FROM SpellListView WHERE spellSlug = 'fireball'").first();
		expect(spell).toEqual({ spellLevel: 3, schoolName: "Evocation" });
	});

	// Druid Features (p. 41) and Wizard Features (p. 77). dnd-app corrects nine cells of the source dataset here.
	it("has the druid's cantrips and the wizard's prepared spells of the SRD tables", async () => {
		const column = async (classSlug: string, columnKey: string) =>
			(
				await env.DB
					.prepare(
						`SELECT columnValue FROM ClassLevelValue JOIN Class USING (classID)
						  WHERE classSlug = ? AND columnKey = ? ORDER BY level`
					)
					.bind(classSlug, columnKey)
					.all<{ columnValue: string }>()
			).results
				.map((r) => r.columnValue)
				.join(" ");
		expect(await column("druid", "cantripsKnown")).toBe("2 2 2 3 3 3 3 3 3 4 4 4 4 4 4 4 4 4 4 4");
		expect(await column("wizard", "preparedSpells")).toBe("4 5 6 7 9 10 11 12 14 15 16 16 17 18 19 21 22 23 24 25");
	});
});
