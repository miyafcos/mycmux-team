import { createContext } from "react";

export const DashboardColumnContext = createContext<"launcherPreview" | "shell" | null>(null);
