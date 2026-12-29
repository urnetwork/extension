import React from "react";
import { getMessage, uiLanguage } from "@/utils/i18n";
import { formatEndDate } from "@/utils/data-plan-alerts";
import { fillPlaceholders } from "@/utils/out-of-balance";

// The grace notice (utils/hosted-proxies.ts), for a user who chose "Not now" in
// the Pro step or is connected: until when the extension works without Pro, as
// the server sent it, and Get UR Pro, which opens the step
// (popup/components/ProStepScreen.tsx) with the price before anything is
// bought. Small, below the button, and never in the way of it. Its close lasts
// the rest of the UTC day, as the other banners' does (DataPlanBanners.tsx).
export const HostedProxiesGraceNotice: React.FC<{
	endTime: number;
	onGetPro: () => void;
	onClose: () => void;
}> = ({ endTime, onGetPro, onClose }) => (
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
		<button
			type="button"
			className="text-xs font-medium underline text-left"
			data-testid="hosted-proxies-get-pro"
			onClick={onGetPro}
		>
			{getMessage("become_supporter")}
		</button>
	</div>
);
