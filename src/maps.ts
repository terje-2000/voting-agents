// Political maps for the result page: the voter, the parties and a "median voter" on a few
// two-axis charts. Each axis is a signed average of stances on a handful of issues (data/axes.json).
import { readFileSync } from "node:fs";
import { parties } from "./data.ts";
import type { Profile } from "./profile.ts";

interface Axis { id: string; label: string; low: string; high: string; issues: [string, number][] }
interface MapDef { id: string; title: string; x: string; y: string }
const spec = JSON.parse(readFileSync("data/axes.json", "utf8")) as {
  axes: Axis[]; maps: MapDef[]; election_2025: { source: string; share: Record<string, number> };
};
const axisById = new Map(spec.axes.map((a) => [a.id, a]));

/** Users needed before their median is shown. Below this it says more about a few people than about voters. */
export const MIN_USERS_FOR_MEDIAN = 10;

type Stances = { issue_id: string; stance: number | null; weight: number }[];

/** -1..1 on the axis, or null if none of its issues are known. */
function place(axis: Axis, stances: Stances): { value: number; n: number } | null {
  let num = 0, den = 0, n = 0;
  for (const [issue, dir] of axis.issues) {
    const s = stances.find((x) => x.issue_id === issue);
    if (!s || s.stance == null || !s.weight) continue;
    num += s.weight * dir * s.stance;
    den += s.weight * 2; // stances run -2..2
    n++;
  }
  return den ? { value: Math.round((num / den) * 1000) / 1000, n } : null;
}

const voterStances = (p: Profile): Stances =>
  p.positions.filter((x) => x.confidence >= 0.3).map((x) => ({ issue_id: x.issue_id, stance: x.stance, weight: x.confidence }));

const partyPlaces = parties.map((party) => {
  const stances: Stances = party.positions.map((x) => ({ issue_id: x.issue_id, stance: x.stance, weight: 0.6 + 0.4 * (x.salience / 3) }));
  return { party, at: Object.fromEntries(spec.axes.map((a) => [a.id, place(a, stances)?.value ?? null])) };
});

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** The voter in the middle if everyone sat exactly where the party they voted for in 2025 sits. */
function weightedMedian(points: { value: number; weight: number }[]): number | null {
  if (!points.length) return null;
  const s = [...points].sort((a, b) => a.value - b.value);
  const half = s.reduce((t, p) => t + p.weight, 0) / 2;
  let acc = 0;
  for (const p of s) { acc += p.weight; if (acc >= half) return p.value; }
  return s.at(-1)!.value;
}

const electionMedian = Object.fromEntries(spec.axes.map((a) => [a.id, weightedMedian(
  partyPlaces
    .filter((p) => p.at[a.id] != null && spec.election_2025.share[p.party.id])
    .map((p) => ({ value: p.at[a.id]!, weight: spec.election_2025.share[p.party.id] })),
)]));
const missingFromElection = Object.keys(spec.election_2025.share).filter((id) => !parties.some((p) => p.id === id));

export interface MapPoint { kind: "you" | "party" | "median_2025" | "median_users"; label: string; color?: string; x: number; y: number }
export interface PoliticalMap {
  id: string; title: string;
  x: { label: string; low: string; high: string };
  y: { label: string; low: string; high: string };
  points: MapPoint[];
  notes: string[];
}

/** Profiles of finished voters who agreed that their profile can be used, for the users' median. */
export function buildMaps(profile: Profile, otherProfiles: Profile[]): PoliticalMap[] {
  const mine = voterStances(profile);
  const others = otherProfiles.map(voterStances);
  return spec.maps.map((m) => {
    const ax = axisById.get(m.x)!, ay = axisById.get(m.y)!;
    const points: MapPoint[] = [];
    const notes: string[] = [];

    for (const p of partyPlaces) {
      const x = p.at[ax.id], y = p.at[ay.id];
      if (x != null && y != null) points.push({ kind: "party", label: p.party.short, color: p.party.color, x, y });
    }
    const ex = electionMedian[ax.id], ey = electionMedian[ay.id];
    if (ex != null && ey != null) points.push({ kind: "median_2025", label: "Median-velger 2025", x: ex, y: ey });

    const users = others
      .map((s) => ({ x: place(ax, s)?.value, y: place(ay, s)?.value }))
      .filter((u): u is { x: number; y: number } => u.x != null && u.y != null);
    if (users.length >= MIN_USERS_FOR_MEDIAN) {
      points.push({ kind: "median_users", label: `Median, ${users.length} brukere`, x: median(users.map((u) => u.x)), y: median(users.map((u) => u.y)) });
    }

    const you = { x: place(ax, mine), y: place(ay, mine) };
    if (you.x && you.y) points.push({ kind: "you", label: "DEG", x: you.x.value, y: you.y.value });
    else {
      const unknown = [!you.x && `«${ax.label}»`, !you.y && `«${ay.label}»`].filter(Boolean).join(" og ");
      notes.push(`Vi vet for lite om hva du mener på ${unknown} til å plassere deg her.`);
    }
    if (you.x && you.y && Math.min(you.x.n, you.y.n) === 1) notes.push("Plasseringen din her bygger på bare ett standpunkt på en av aksene, så den er usikker.");

    return {
      id: m.id, title: m.title,
      x: { label: ax.label, low: ax.low, high: ax.high },
      y: { label: ay.label, low: ay.low, high: ay.high },
      points, notes,
    };
  });
}

export const mapsMethod = {
  median_2025: `Median-velger 2025: velgeren i midten hvis alle sto der partiet de stemte på i 2025 står, vektet med stemmeandelen (kilde: ${spec.election_2025.source}).` +
    (missingFromElection.length ? ` ${missingFromElection.map((id) => id === "r" ? "Rødt" : id).join(", ")} er ikke med fordi vi mangler programmet.` : ""),
  median_users: `Median for brukere vises når minst ${MIN_USERS_FOR_MEDIAN} personer som har sagt ja til at profilen kan brukes, er ferdige. De som bruker valgomaten er ikke et representativt utvalg av velgerne.`,
  axes: "Hver akse er et snitt av standpunkter på noen få saker fra partiprogrammene. Kartet forenkler: to personer på samme punkt kan være uenige om mye.",
};
