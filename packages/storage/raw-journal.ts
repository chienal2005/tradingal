import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, appendFileSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { EventEnvelope } from '../domain/index.js';
import { EventEnvelopeSchema } from '../domain/index.js';

export interface SegmentManifest {
  readonly fileName: string;
  readonly eventCount: number;
  readonly sha256: string;
  readonly updatedAt: string;
}

/**
 * Immutable append-only NDJSON raw event journal with deduplication and SHA-256 checksums.
 */
export class RawEventJournal {
  private readonly dir: string;
  private readonly seenIds = new Set<string>();

  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(this.dir, { recursive: true });
    this.loadExistingIds();
  }

  private loadExistingIds(): void {
    if (!existsSync(this.dir)) return;
    for (const file of readdirSync(this.dir)) {
      if (!file.endsWith('.ndjson')) continue;
      const lines = readFileSync(join(this.dir, file), 'utf8').split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as { eventId?: string };
          if (parsed.eventId) {
            this.seenIds.add(parsed.eventId);
          }
        } catch {
          // Ignore corrupt trailing partial line during scan; verifySegment catches checksum mismatch.
        }
      }
    }
  }

  private segmentNameFor(tsMs: number): string {
    const day = new Date(tsMs + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
    return `events-${day}.ndjson`;
  }

  /**
   * Append an event envelope if not already seen. Validates against EventEnvelopeSchema.
   * Returns true if written, false if deduplicated.
   */
  append(event: EventEnvelope): boolean {
    const validated = EventEnvelopeSchema.parse(event) as EventEnvelope;
    if (this.seenIds.has(validated.eventId)) {
      return false;
    }
    const fileName = this.segmentNameFor(validated.receivedTs);
    const fullPath = join(this.dir, fileName);
    appendFileSync(fullPath, `${JSON.stringify(validated)}\n`, 'utf8');
    this.seenIds.add(validated.eventId);
    return true;
  }

  /**
   * Read all events across segments ordered deterministically by receivedTs, then insertion order.
   */
  readAll(): EventEnvelope[] {
    if (!existsSync(this.dir)) return [];
    const files = readdirSync(this.dir)
      .filter((f) => f.endsWith('.ndjson'))
      .sort();
    const out: EventEnvelope[] = [];
    for (const f of files) {
      const lines = readFileSync(join(this.dir, f), 'utf8').split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        out.push(JSON.parse(line) as EventEnvelope);
      }
    }
    return out.sort((a, b) => a.receivedTs - b.receivedTs);
  }

  /**
   * Compute and persist SHA-256 manifest for a segment file.
   */
  writeManifest(fileName: string): SegmentManifest {
    const fullPath = join(this.dir, fileName);
    const raw = readFileSync(fullPath);
    const sha256 = createHash('sha256').update(raw).digest('hex');
    const eventCount = raw
      .toString('utf8')
      .split('\n')
      .filter((l) => l.trim().length > 0).length;
    const manifest: SegmentManifest = {
      fileName,
      eventCount,
      sha256,
      updatedAt: new Date().toISOString(),
    };
    writeFileSync(join(this.dir, `${fileName}.sha256.json`), JSON.stringify(manifest, null, 2), 'utf8');
    return manifest;
  }

  verifyManifest(fileName: string): boolean {
    const manifestPath = join(this.dir, `${fileName}.sha256.json`);
    const dataPath = join(this.dir, fileName);
    if (!existsSync(manifestPath) || !existsSync(dataPath)) return false;
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as SegmentManifest;
    const actual = createHash('sha256').update(readFileSync(dataPath)).digest('hex');
    return actual === manifest.sha256;
  }
}
