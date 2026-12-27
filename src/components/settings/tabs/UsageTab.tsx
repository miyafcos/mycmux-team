import type { AccountManagementSection } from "../../../lib/tabAccounts";
import { AccountBackups, CliAccountsPanel } from "../CliAccountsPanel";
import { SettingCard, SettingScreenName } from "../SettingControls";
import { AgentServicesTab } from "./AgentServicesTab";
import { JevApiKeyRow } from "./JevSettingsSection";

export function UsageTab({ accountSection, onLoginOpened }: {
  accountSection?: AccountManagementSection;
  onLoginOpened?: () => void;
} = {}) {
  return (
    <div className="cmux-accounts" style={{ minWidth: 0, overflowWrap: "anywhere", fontSize: "var(--cmux-font-size-sm)" }}>
      <style>{accountStyles}</style>
      <SettingScreenName>アカウント・使用量</SettingScreenName>
      <SettingCard>
        <CliAccountsPanel accountSection={accountSection} onLoginOpened={onLoginOpened} />
      </SettingCard>
      <AgentServicesTab />
      <SettingCard>
        <JevApiKeyRow />
        <AccountBackups />
      </SettingCard>
    </div>
  );
}

const accountStyles = `
.cmux-accounts .cmux-set-row {
  flex-wrap: wrap;
  gap: var(--cmux-space-3);
}
.cmux-accounts .cmux-set-controls {
  min-width: 0;
  max-width: 100%;
}
.cmux-account-list {
  container: accounts / inline-size;
}
.cmux-account-line, .cmux-account-provider, .cmux-account-detail {
  padding: 8px 14px;
  border-top: 1px solid var(--cmux-border-hairline);
}
.cmux-account-line {
  display: grid;
  grid-template-columns: minmax(0, 1fr) repeat(2, minmax(0, 1fr)) minmax(0, 1.65fr);
  align-items: center;
  gap: 6px 12px;
}
.cmux-account-columns {
  border: 0;
  font-weight: 600;
}
.cmux-account-provider, .cmux-account-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 8px;
}
.cmux-account-provider {
  background: var(--cmux-hover);
}
.cmux-account-provider > :last-child, .cmux-account-list button {
  max-width: 100%;
}
.cmux-account-list [data-account-subscription] {
  display: flex !important;
  flex-wrap: wrap;
}
.cmux-account-list [data-account-subscription] > span {
  white-space: normal !important;
}
.cmux-account-actions {
  justify-content: flex-end;
}
.cmux-account-list button {
  white-space: normal;
  word-break: keep-all;
  overflow-wrap: anywhere;
}
.cmux-account-detail, .cmux-account-meter, .cmux-account-columns {
  color: var(--cmux-text-secondary);
  font-size: var(--cmux-text-12);
}
.cmux-account-period {
  display: none;
}
@container accounts (max-width: 660px) {
  .cmux-account-columns { display: none; }
  .cmux-account-line:not(.cmux-account-columns) {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .cmux-account-line > :first-child, .cmux-account-actions {
    grid-column: 1 / -1;
  }
  .cmux-account-period { display: block; }
}
@container accounts (max-width: 300px) {
  .cmux-account-line:not(.cmux-account-columns) { grid-template-columns: minmax(0, 1fr); }
}
`;
