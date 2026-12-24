import { withUnistyles } from "react-native-unistyles";
import { useProviderIcon } from "@/components/provider-icons";
import { useIsClassicTheme } from "@/styles/use-is-classic-theme";
import { ICON_SIZE } from "@/styles/theme";
import { AgentProfileGlyph } from "./agent-profile-glyph";
import { resolveAgentProfileIconKey } from "./profile-appearance";

function RawProviderGlyph({
  providerId,
  serverId,
  size,
  color,
}: {
  providerId: string;
  serverId: string | null;
  size: number;
  color: string;
}) {
  const ProviderIcon = useProviderIcon(providerId, serverId);
  return <ProviderIcon size={size} color={color} />;
}

const ProviderGlyph = withUnistyles(RawProviderGlyph, (theme) => ({
  color: theme.colors.foregroundMuted,
}));

/**
 * A profile's own icon or, on the classic themes, its provider's when it names none, as the
 * composer's profile selector shows it. Other themes keep the default profile glyph.
 */
export function ProfileLeadGlyph({
  icon,
  color,
  providerId,
  serverId,
  size = ICON_SIZE.md,
}: {
  icon?: string;
  color?: string;
  providerId?: string;
  serverId: string | null;
  size?: number;
}) {
  const classic = useIsClassicTheme();
  if (classic && providerId && !resolveAgentProfileIconKey(icon)) {
    return <ProviderGlyph providerId={providerId} serverId={serverId} size={size} />;
  }
  return <AgentProfileGlyph icon={icon} color={color} size={size} />;
}
