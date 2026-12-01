/**
 * Export menu — multiple export formats for the current project.
 */

import { useState } from 'react';
import {
  exportAsVlx,
  exportAsJson,
  exportAsHtmlReport,
  triggerDownload,
  safeFilename,
} from '../../utils/exportFormats';
import { buildWokwiExport } from '../../utils/wokwiZip';
import { buildVlxPayload, announceProjectIo } from '../../utils/vlxFile';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';

interface ExportMenuProps {
  onClose: () => void;
}

export const ExportMenu: React.FC<ExportMenuProps> = ({ onClose }) => {
  const [exporting, setExporting] = useState<string | null>(null);
  const projectName = useWorkspaceStore((s) => s.projectName || 'circuit-muse-project');

  const handleExport = async (format: string) => {
    setExporting(format);
    try {
      const name = projectName;
      switch (format) {
        case 'vlx': {
          const blob = exportAsVlx(name);
          triggerDownload(blob, safeFilename(name, 'vlx'));
          break;
        }
        case 'json': {
          const blob = exportAsJson(name);
          triggerDownload(blob, safeFilename(name, 'json'));
          break;
        }
        case 'zip': {
          const { blob, warnings } = await buildWokwiExport(buildVlxPayload({ name }));
          triggerDownload(blob, safeFilename(name, 'zip'));
          if (warnings.length) {
            announceProjectIo({
              kind: 'warning',
              title: `Exported ${safeFilename(name, 'zip')}, but Wokwi can't hold everything`,
              warnings,
            });
          }
          break;
        }
        case 'html': {
          const blob = exportAsHtmlReport(name);
          triggerDownload(blob, safeFilename(name, 'html'));
          break;
        }
        case 'kicad_sch':
        case 'net':
        case 'kicad_zip': {
          // KiCad writers are loaded only when used.
          const { downloadKicad } = await import('../../schematic/download');
          await downloadKicad(format === 'kicad_zip' ? 'zip' : format, name);
          break;
        }
      }
      onClose();
    } catch (err) {
      console.error('Export failed:', err);
      announceProjectIo({
        kind: 'error',
        title: `Export failed: ${err instanceof Error ? err.message : String(err)}`,
      });
      // Close so the notice under the overlay is visible.
      onClose();
    } finally {
      setExporting(null);
    }
  };

  return (
    <div className="export-overlay" onClick={onClose}>
      <div className="export-modal" onClick={(e) => e.stopPropagation()}>
        <div className="export-header">
          <h3>Export Project</h3>
          <button className="export-close" onClick={onClose} type="button">
            {'\u2715'}
          </button>
        </div>
        <div className="export-list">
          <button
            className="export-item"
            onClick={() => handleExport('vlx')}
            disabled={!!exporting}
            type="button"
          >
            <div className="export-item-name">.vlx (Native Format)</div>
            <div className="export-item-desc">Single-file JSON snapshot, full fidelity</div>
          </button>
          <button
            className="export-item"
            onClick={() => handleExport('zip')}
            disabled={!!exporting}
            type="button"
          >
            <div className="export-item-name">.zip (Wokwi Compatible)</div>
            <div className="export-item-desc">diagram.json + sketch files, importable in Wokwi</div>
          </button>
          <button
            className="export-item"
            onClick={() => handleExport('json')}
            disabled={!!exporting}
            type="button"
          >
            <div className="export-item-name">.json (Raw Data)</div>
            <div className="export-item-desc">Full project state as JSON</div>
          </button>
          <button
            className="export-item"
            onClick={() => handleExport('html')}
            disabled={!!exporting}
            type="button"
          >
            <div className="export-item-name">.html (Report)</div>
            <div className="export-item-desc">Shareable HTML report with boards, components, code</div>
          </button>
          <button
            className="export-item"
            onClick={() => handleExport('kicad_sch')}
            disabled={!!exporting}
            type="button"
          >
            <div className="export-item-name">KiCad schematic (.kicad_sch)</div>
            <div className="export-item-desc">Opens in KiCad 8/9 with every part, label and net</div>
          </button>
          <button
            className="export-item"
            onClick={() => handleExport('net')}
            disabled={!!exporting}
            type="button"
          >
            <div className="export-item-name">KiCad netlist (.net)</div>
            <div className="export-item-desc">Parts and connections for KiCad PCB import</div>
          </button>
          <button
            className="export-item"
            onClick={() => handleExport('kicad_zip')}
            disabled={!!exporting}
            type="button"
          >
            <div className="export-item-name">KiCad project (.zip)</div>
            <div className="export-item-desc">Project file + schematic + netlist in one folder</div>
          </button>
        </div>
      </div>

      <style>{`
        .export-overlay {
          position: fixed;
          inset: 0;
          background: rgba(0, 0, 0, 0.5);
          z-index: 10000;
          display: flex;
          align-items: center;
          justify-content: center;
        }
        .export-modal {
          width: 420px;
          background: #1e1e23;
          border: 1px solid #2c2c33;
          border-radius: 8px;
          overflow: hidden;
        }
        .export-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 14px 18px;
          border-bottom: 1px solid #2c2c33;
        }
        .export-header h3 { margin: 0; font-size: 16px; }
        .export-close {
          background: transparent;
          border: none;
          color: #888;
          cursor: pointer;
          font-size: 16px;
        }
        .export-close:hover { color: #e6e6e9; }
        .export-list {
          padding: 8px;
        }
        .export-item {
          display: block;
          width: 100%;
          text-align: left;
          padding: 12px 14px;
          border: none;
          background: transparent;
          color: #e6e6e9;
          cursor: pointer;
          border-radius: 6px;
          font-family: inherit;
        }
        .export-item:hover { background: #2c2c33; }
        .export-item:disabled { opacity: 0.5; cursor: wait; }
        .export-item-name { font-size: 14px; font-weight: 500; }
        .export-item-desc { font-size: 12px; color: #888; margin-top: 2px; }
      `}</style>
    </div>
  );
};
