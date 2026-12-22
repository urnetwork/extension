import React from "react";
import { getMessage } from "@/utils/i18n";
import type { ClientLimitAlert } from "@/utils/connection-manager";
import { GET_PRO_CLIENT_LIMIT_URL } from "@/utils/get-pro-link";

// The popup's device-limit notice (owner approval 2026-12-21), the extension's
// port of the apps' client limit notice: the network's connected devices fill
// its plan's concurrent limit, and the platform refuses the install's hosted
// proxy, which counts toward it (pro.yml concurrent_clients). The health check
// learns it from the server's proxies list (utils/proxy-health.ts); before, the
// popup said it was waiting for a provider. It says what the apps say, with
// their approved strings:
// - upgrade (a free network): UR Pro lifts the limit, or URnetwork can be
//   disconnected on another device; its way forward is ur.io's Get Pro, opened
//   at the apps' feature_gate entry point. While the proxy holds the traffic,
//   ur.io cannot load through it, so it says to press Disconnect first, as the
//   out-of-data alert does. After a Disconnect the notice stays, with its link,
//   until the popup closes.
// - remove_client (Pro at its limit, an Embed allowance): no upgrade lifts it;
//   signing out on a device no longer used frees a slot. No sale.
export const ClientLimitNotice: React.FC<{ alert: ClientLimitAlert }> = ({ alert }) => {
	const upgrade = alert.prompt === "upgrade";
	return (
		<div
			className="mt-2 flex flex-col gap-1"
			data-testid="client-limit-notice"
			data-client-limit-prompt={alert.prompt}
			data-client-limit-held={alert.held ? "true" : "false"}
		>
			<span className="text-xs font-semibold" role="alert" style={{ color: "var(--ur-color-yellow-light)" }}>
				{getMessage("client_limit_reached")}
			</span>
			<span className="text-xs">
				{getMessage(upgrade ? "client_limit_upgrade_message" : "client_limit_remove_client_message")}
			</span>
			{upgrade && alert.held && (
				<span className="text-xs opacity-80">{getMessage("insufficient_balance_disconnect_first")}</span>
			)}
			{upgrade && (
				<div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
					<a
						className="text-xs font-medium underline"
						href={GET_PRO_CLIENT_LIMIT_URL}
						target="_blank"
						rel="noopener noreferrer"
					>
						{getMessage("get_pro")}
					</a>
				</div>
			)}
		</div>
	);
};

export default ClientLimitNotice;
