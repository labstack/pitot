import type { IconProps } from "@phosphor-icons/react";

export const iconSize = { inline: 16, navigation: 18, action: 20 } as const;
export const iconDefaults = { size: iconSize.inline, weight: "regular" } satisfies IconProps;
