import { useEffect, useState } from "react";

// the time now, a minute at a time, for the free data's refresh countdown
export function useMinuteClock(): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const interval = setInterval(() => setNow(Date.now()), 60_000);
		return () => clearInterval(interval);
	}, []);
	return now;
}
