import { css } from "lit";

export const menuItemStyles = css`
	:host {
		width: 100%;
		box-sizing: border-box;
		display: block;
	}

	/* a button with none of a button's looks, so the keyboard reaches the item */
	.menu-item-content {
		margin: 0;
		border: 0;
		background: none;
		font: inherit;
		color: inherit;
		text-align: inherit;
		box-sizing: border-box;
		width: 100%;
		padding: var(--ur-space-sm) var(--ur-space-md);
		cursor: pointer;
		display: block;
	}

	:host(:hover) .menu-item-content {
		background-color: color-mix(
			in srgb,
			var(--ur-color-black, #101010),
			#fff 9%
		);
	}

	/* inside the item: the menu around it clips */
	.menu-item-content:focus-visible {
		outline: 2px solid var(--ur-color-focus, #d6e6f4);
		outline-offset: -2px;
	}

	:host(:not(:last-child)) {
		border-bottom: 1px solid var(--ur-color-border, rgba(255, 255, 255, 0.1));
	}
`;
