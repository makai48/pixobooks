import ImportDataModal, {
  type ImportBackupActor,
} from "@/components/features/settings/ImportDataModal";
import BackupManager from "@/components/features/settings/BackupManager";
import WipeDataPanel from "@/components/features/settings/WipeDataPanel";
import AppMaintenancePanel from "@/components/features/settings/AppMaintenancePanel";
import { Section } from "../fields";
import { useSettings } from "../settingsContext";
import { useAuth } from "@/hooks/useAuth";

export default function ExportSection() {
  const { profile, canExport, canWipe } = useSettings();
  const { can } = useAuth();
  // Each panel has its own grant: a plain export must not imply the ability
  // to import over stored rows or to restore/delete cloud backups.
  const canImport = can("settings.import") || can("settings.manage");
  const canBackups = can("settings.backups") || can("settings.manage");
  const actor = profile
    ? ({ id: profile.id, name: profile.name, role: profile.role } as ImportBackupActor)
    : undefined;

  return (
    <>
      {(canExport || canWipe || canImport || canBackups) && (
        <Section
          id="export"
          title="10. Import &amp; Backup"
          desc="Bring data in from a JSON export, send any dataset out, or erase app data permanently"
        >
          {canExport && (
            <>
              {canImport && <ImportDataModal variant="inline" actor={actor} />}
              {canBackups && <BackupManager actor={actor} />}
            </>
          )}
          {!canExport && canImport && <ImportDataModal variant="inline" actor={actor} />}
          {!canExport && !canImport && canBackups && <BackupManager actor={actor} />}
          {canWipe && <WipeDataPanel actor={actor} />}
          <AppMaintenancePanel />
        </Section>
      )}
    </>
  );
}
