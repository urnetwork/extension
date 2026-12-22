import React from "react";
import { UrButton, UrText } from "@urnetwork/elements/react";
import { getMessage, uiLanguage } from "@/utils/i18n";
import { GET_PRO_HOSTED_PROXIES_URL } from "@/utils/get-pro-link";
import { formatEndDate } from "@/utils/data-plan-alerts";
import { fillPlaceholders } from "@/utils/out-of-balance";

// Hosted proxies as a part of Pro, in the popup (utils/hosted-proxies.ts).

// The Pro screen, in place of Connect: the extension is part of Pro, and one
// button, ur.io's Get Pro, named as the trial when a year of Pro starts with
// one. It is a state and no error: no Retry, and no wait for a provider. `ended`:
// the extension took the proxy off because the server refuses it, so it says
// first what that changed for this browser.
export const ProRequiredPanel: React.FC<{ ended: boolean; trial: boolean }> = ({ ended, trial }) => (
	<div
		className="flex flex-col gap-3"
		data-testid="pro-required"
		data-pro-required-ended={ended ? "true" : "false"}
	>
		<span className="text-sm font-medium" role="status">
			{getMessage("extension_pro_required")}
		</span>
		{ended && (
			<span className="text-xs opacity-80" data-testid="pro-required-direct">
				{getMessage("extension_traffic_direct_now")}
			</span>
		)}
		<UrButton fullWidth onClick={() => window.open(GET_PRO_HOSTED_PROXIES_URL, "_blank", "noopener,noreferrer")}>
			<UrText>{getMessage(trial ? "start_free_trial" : "get_pro")}</UrText>
		</UrButton>
	</div>
);

// The grace notice: until when the extension works without Pro, as the server
// sent it, and Get Pro. Small, below the button, and never in the way of it.
// Its close lasts the rest of the UTC day, as the other banners' does
// (DataPlanBanners.tsx).
export const HostedProxiesGraceNotice: React.FC<{ endTime: number; onClose: () => void }> = ({ endTime, onClose }) => (
	<div className="mt-2 flex flex-col gap-1" data-testid="hosted-proxies-grace">
		<div className="flex items-start justify-between gap-2">
			<span className="text-xs" role="status">
				{fillPlaceholders(getMessage("extension_grace"), { date: formatEndDate(endTime, uiLanguage()) })}
			</span>
			<button
				type="button"
				className="text-xs leading-none opacity-70 hover:opacity-100"
				aria-label={getMessage("close")}
				title={getMessage("close")}
				data-close-banner="hostedProxiesGrace"
				onClick={onClose}
			>
				<span aria-hidden="true">×</span>
			</button>
		</div>
		<a
			className="text-xs font-medium underline"
			href={GET_PRO_HOSTED_PROXIES_URL}
			target="_blank"
			rel="noopener noreferrer"
		>
			{getMessage("get_pro")}
		</a>
	</div>
);
