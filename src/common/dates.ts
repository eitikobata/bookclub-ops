export const DAY = 24 * 3600 * 1000;

export const addDays = (d: Date, n: number) => new Date(d.getTime() + n * DAY);

export const addMonths = (d: Date, n: number) => {
  const r = new Date(d);
  r.setUTCMonth(r.getUTCMonth() + n);
  return r;
};

/** Midnight UTC of the given instant: cycle windows and simulated days are whole UTC days. */
export const startOfUtcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
