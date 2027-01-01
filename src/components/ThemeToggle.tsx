import { useTheme } from "../lib/theme";

/** Named after what it switches to. */
export function ThemeToggle() {
  const { theme, toggle } = useTheme();
  return (
    <button className="nav-link nav-button" type="button" onClick={toggle}>
      {theme === "dark" ? "Light mode" : "Dark mode"}
    </button>
  );
}
