import type { ExportDownload } from './api';

function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  // Revoking in the same task can cancel the download in some browsers.
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

/**
 * Saves a compliance export byte for byte as `filename` and, when the server
 * signed it, its detached signature as `<filename>.sig` (the JSON the CLI
 * writes), so `promptsheon evidence verify <filename> <keys.pem>` checks it.
 */
export function saveExportDownload(download: ExportDownload, filename: string): void {
  saveBlob(new Blob([download.bytes], { type: 'application/json' }), filename);
  if (download.signature) {
    saveBlob(new Blob([`${JSON.stringify(download.signature)}\n`], { type: 'application/json' }), `${filename}.sig`);
  }
}
