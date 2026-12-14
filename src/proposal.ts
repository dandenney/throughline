import type { DatabaseSync } from "node:sqlite";
import type { TimeWindow } from "./calendar.ts";
import { z } from "zod";
import { itemId, memorySource } from "./recap.ts";

const proposalId = z.string().trim().min(1).max(200);
export const proposalInput = z.strictObject({
  itemId,
  proposalId,
  text: z.string().trim().min(1).max(3000),
  source: memorySource,
});
export const commitmentInput = z.strictObject({ itemId, proposalId, source: memorySource });

export const ADOPTION_ERRORS = {
  "unknown-proposal": { status: 404, error: "No Proposal exists with that ID for this item." },
  conflict: { status: 409, error: "This Commitment already has a different source." },
} as const;

type ProposalInput = z.infer<typeof proposalInput>;
type CommitmentInput = z.infer<typeof commitmentInput>;
type Proposal = ProposalInput & { recordedAt: string };
type Commitment = CommitmentInput & { recordedAt: string };

export function createProposalStore(database: DatabaseSync, now: () => Date) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS proposal (
      itemId TEXT NOT NULL REFERENCES overview_item (itemId),
      proposalId TEXT NOT NULL,
      text TEXT NOT NULL,
      source TEXT NOT NULL,
      recordedAt TEXT NOT NULL,
      PRIMARY KEY (itemId, proposalId)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS commitment (
      itemId TEXT NOT NULL,
      proposalId TEXT NOT NULL,
      source TEXT NOT NULL,
      recordedAt TEXT NOT NULL,
      PRIMARY KEY (itemId, proposalId),
      FOREIGN KEY (itemId, proposalId) REFERENCES proposal (itemId, proposalId)
    ) STRICT;
  `);

  const findItem = database.prepare("SELECT 1 FROM overview_item WHERE itemId = ?");
  const findProposal = database.prepare("SELECT * FROM proposal WHERE itemId = ? AND proposalId = ?");
  const findCommitment = database.prepare("SELECT * FROM commitment WHERE itemId = ? AND proposalId = ?");
  const itemProposals = database.prepare("SELECT * FROM proposal WHERE itemId = ? ORDER BY rowid DESC");
  const itemCommitments = database.prepare("SELECT * FROM commitment WHERE itemId = ? ORDER BY rowid DESC");
  const dashboardDecisions = database.prepare(`
    SELECT p.*, i.title AS itemTitle, c.source AS commitmentSource, c.recordedAt AS committedAt
    FROM proposal p
    JOIN overview_item i ON i.itemId = p.itemId
    LEFT JOIN commitment c ON c.itemId = p.itemId AND c.proposalId = p.proposalId
    ORDER BY coalesce(c.recordedAt, p.recordedAt) DESC, p.rowid DESC
  `);
  const changedProposals = database.prepare("SELECT * FROM proposal WHERE recordedAt >= ? AND recordedAt < ?");
  const changedCommitments = database.prepare("SELECT * FROM commitment WHERE recordedAt >= ? AND recordedAt < ?");
  const insertProposal = database.prepare(`
    INSERT INTO proposal (itemId, proposalId, text, source, recordedAt)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT (itemId, proposalId) DO NOTHING RETURNING *
  `);
  const insertCommitment = database.prepare(`
    INSERT INTO commitment (itemId, proposalId, source, recordedAt)
    VALUES (?, ?, ?, ?) ON CONFLICT (itemId, proposalId) DO NOTHING RETURNING *
  `);

  return {
    decisions() {
      const rows = dashboardDecisions.all() as (Proposal & { itemTitle: string } & (
        { committedAt: string; commitmentSource: string } | { committedAt: null; commitmentSource: null }
      ))[];
      return rows.map(({ committedAt, commitmentSource, ...proposal }) => ({
        ...proposal,
        commitment: committedAt === null ? null : { recordedAt: committedAt, source: commitmentSource },
      }));
    },
    save({ itemId, proposalId, text, source }: ProposalInput) {
      if (!findItem.get(itemId)) return { status: "unknown-item" as const };
      const row = insertProposal.get(itemId, proposalId, text, source, now().toISOString()) as Proposal | undefined;
      if (row) return { status: "created" as const, proposal: row };
      const existing = findProposal.get(itemId, proposalId) as Proposal;
      if (existing.text !== text || existing.source !== source) return { status: "conflict" as const };
      return { status: "replayed" as const, proposal: existing };
    },
    adopt({ itemId, proposalId, source }: CommitmentInput) {
      if (!findProposal.get(itemId, proposalId)) return { status: "unknown-proposal" as const };
      const row = insertCommitment.get(itemId, proposalId, source, now().toISOString()) as Commitment | undefined;
      if (row) return { status: "created" as const, commitment: row };
      const existing = findCommitment.get(itemId, proposalId) as Commitment;
      if (existing.source !== source) return { status: "conflict" as const };
      return { status: "replayed" as const, commitment: existing };
    },
    changes({ startInclusive, endExclusive }: TimeWindow) {
      return [
        ...(changedProposals.all(startInclusive, endExclusive) as Proposal[]).map((record) => ({ type: "proposal" as const, record })),
        ...(changedCommitments.all(startInclusive, endExclusive) as Commitment[]).map((record) => ({ type: "commitment" as const, record })),
      ];
    },
    list(id: string) {
      return {
        proposals: itemProposals.all(id) as Proposal[],
        commitments: itemCommitments.all(id) as Commitment[],
      };
    },
  };
}
