import { BadRequestException } from '@nestjs/common';

/** `from`/`to` query params as YYYY-MM-DD (UTC midnight); 400 on anything else. */
export function parseDateRange(from?: string, to?: string) {
  const parse = (v: string | undefined, name: string) => {
    if (v === undefined) return undefined;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new BadRequestException(`${name} must be YYYY-MM-DD`);
    const d = new Date(`${v}T00:00:00Z`);
    if (Number.isNaN(d.getTime())) throw new BadRequestException(`${name} is not a valid date`);
    return d;
  };
  const range = { from: parse(from, 'from'), to: parse(to, 'to') };
  if (range.from && range.to && !(range.from < range.to)) throw new BadRequestException('from must be before to');
  return range;
}
