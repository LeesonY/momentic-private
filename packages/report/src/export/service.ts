import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { Artifact, Report, Export } from '@localqa/contracts';
import { parseContract } from '@localqa/contracts';
import { StorageError } from '@localqa/storage';
import type {
  ArtifactStorageBackend,
  ManifestMap,
} from '../artifacts/types.js';
import { renderMarkdownReport } from './markdown.js';
import { createOfflineZipArchive, type ManifestDocument } from './zip.js';

export interface ExportServiceOptions {
  artifactStore: ArtifactStorageBackend;
}

export interface PreparedZipExport {
  exportRecord: Export;
  zipArtifact: Artifact;
  zipBuffer: Buffer;
  filename: string;
  manifestDocument: ManifestDocument;
  retainDays: number;
}

export class ExportService {
  readonly artifactStore: ArtifactStorageBackend;

  constructor(options: ExportServiceOptions) {
    this.artifactStore = options.artifactStore;
  }

  exportJson(report: Report): { content: string; filename: string } {
    const isSnapshot = !['completed', 'cancelled', 'failed'].includes(
      report.run.status,
    );
    const suffix = isSnapshot ? '-snapshot' : '';
    const filename = `localqa-report-${report.run.id}${suffix}.json`;
    return {
      content: JSON.stringify(report, null, 2),
      filename,
    };
  }

  exportMarkdown(
    report: Report,
    manifest?: ManifestMap,
  ): { content: string; filename: string } {
    const isSnapshot = !['completed', 'cancelled', 'failed'].includes(
      report.run.status,
    );
    const suffix = isSnapshot ? '-snapshot' : '';
    const filename = `localqa-report-${report.run.id}${suffix}.md`;
    return {
      content: renderMarkdownReport(report, manifest),
      filename,
    };
  }

  /**
   * Build the offline ZIP archive and persist its blob to the artifact store
   * completely outside any database transaction.
   */
  async prepareZipExport(
    report: Report,
    manifest: ManifestMap,
    options?: { retainDays?: number },
  ): Promise<PreparedZipExport> {
    const isSnapshot = !['completed', 'cancelled', 'failed'].includes(
      report.run.status,
    );
    const suffix = isSnapshot ? '-snapshot' : '';
    const filename = `localqa-export-${report.run.id}${suffix}.zip`;

    const { zipBuffer, manifestDocument } = await createOfflineZipArchive(
      report,
      manifest,
      this.artifactStore,
    );

    const artifactId = randomUUID();
    const retainDays = options?.retainDays ?? 30;

    // 1. Put ZIP into ArtifactStore (outside DB transaction)
    const zipArtifact = await this.artifactStore.put(
      {
        id: artifactId,
        projectId: report.run.projectId,
        runId: report.run.id,
        kind: 'export',
        redaction: 'not_needed',
        bytes: zipBuffer.byteLength,
        sha256: this.artifactStore.checksum(zipBuffer),
        error: null,
      },
      zipBuffer,
    );

    // 2. Build validated Export record
    const exportId = randomUUID();
    const exportRecord: Export = {
      id: exportId,
      runId: report.run.id,
      status: 'ready',
      format: 'zip',
      artifactId,
      snapshotAt: new Date().toISOString(),
      error: null,
    };

    const validatedExport = parseContract('Export', exportRecord);

    return {
      exportRecord: validatedExport,
      zipArtifact,
      zipBuffer,
      filename,
      manifestDocument,
      retainDays,
    };
  }

  /**
   * Persist an already-prepared ZIP export's DB rows inside a short write
   * transaction.
   */
  async persistZipExport(
    client: PoolClient,
    report: Report,
    prepared: PreparedZipExport,
  ): Promise<Export> {
    await client.query(
      `INSERT INTO artifacts(id, project_id, run_id, document, retain_until, held)
       VALUES($1, $2, $3, $4, clock_timestamp() + ($5 || ' days')::interval, false)`,
      [
        prepared.zipArtifact.id,
        report.run.projectId,
        report.run.id,
        prepared.zipArtifact,
        prepared.retainDays,
      ],
    );

    await client.query(
      `INSERT INTO exports(id, project_id, run_id, status, document, report_snapshot, artifact_id, retain_until, held)
       VALUES($1, $2, $3, 'ready', $4, $5, $6, clock_timestamp() + ($7 || ' days')::interval, false)`,
      [
        prepared.exportRecord.id,
        report.run.projectId,
        report.run.id,
        prepared.exportRecord,
        report,
        prepared.zipArtifact.id,
        prepared.retainDays,
      ],
    );

    return prepared.exportRecord;
  }

  async exportZip(
    client: PoolClient,
    report: Report,
    manifest: ManifestMap,
    options?: { retainDays?: number },
  ): Promise<{
    exportRecord: Export;
    zipBuffer: Buffer;
    filename: string;
    manifestDocument: ManifestDocument;
  }> {
    const prepared = await this.prepareZipExport(report, manifest, options);
    try {
      await this.persistZipExport(client, report, prepared);
    } catch (error) {
      await this.artifactStore
        .delete(report.run.projectId, report.run.id, prepared.zipArtifact.id)
        .catch(() => {});
      throw error;
    }

    return {
      exportRecord: prepared.exportRecord,
      zipBuffer: prepared.zipBuffer,
      filename: prepared.filename,
      manifestDocument: prepared.manifestDocument,
    };
  }

  async getExport(
    client: PoolClient,
    projectId: string,
    exportId: string,
  ): Promise<{ exportRecord: Export; zipBuffer: Buffer }> {
    const row = (
      await client.query<{
        id: string;
        project_id: string;
        run_id: string;
        document: Export;
        artifact_id: string;
      }>('SELECT * FROM exports WHERE project_id = $1 AND id = $2', [
        projectId,
        exportId,
      ])
    ).rows[0];

    if (!row) {
      throw new StorageError('NOT_FOUND');
    }

    const zipBuffer = await this.artifactStore.get(
      projectId,
      row.run_id,
      row.artifact_id,
    );

    return {
      exportRecord: row.document,
      zipBuffer,
    };
  }
}
