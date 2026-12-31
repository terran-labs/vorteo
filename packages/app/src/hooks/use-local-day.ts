import { useEffect, useState } from "react";

function startOfDay(at: Date, daysLater = 0): Date {
  return new Date(at.getFullYear(), at.getMonth(), at.getDate() + daysLater);
}

/** The start of today where the device is, renewed at each midnight while `enabled`. */
export function useLocalDay(enabled: boolean): Date {
  const [day, setDay] = useState(() => startOfDay(new Date()));
  useEffect(() => {
    if (!enabled) return undefined;
    const now = new Date();
    if (startOfDay(now).getTime() !== day.getTime()) {
      setDay(startOfDay(now));
      return undefined;
    }
    // A timer that fires early sets the same day again, which arms the next one.
    const timer = setTimeout(
      () => setDay(startOfDay(new Date())),
      startOfDay(now, 1).getTime() - now.getTime(),
    );
    return () => clearTimeout(timer);
  }, [day, enabled]);
  return day;
}
