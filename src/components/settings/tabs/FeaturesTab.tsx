import { SettingScreenName } from "../SettingControls";
import { featuresStrings } from "../settingsStrings";
import { AiTab } from "./AiTab";
import { AutomationTab } from "./AutomationTab";

export function FeaturesTab() {
  return (
    <>
      <SettingScreenName>{featuresStrings.title}</SettingScreenName>
      <div className="cmux-set-features">
        <AiTab />
        <AutomationTab />
      </div>
    </>
  );
}
