// Shared by the server, which sends the confirmation email, and the admin page, which previews it.
export const PLACEHOLDERS = {
  first_name: "Runner's first name",
  last_name: "Runner's last name",
  code: 'Confirmation code',
  shirt: 'Shirt size and color',
  year: 'Event year',
  race_date: 'Event date',
  start_time: 'Start time',
  packet_pickup: 'Packet pickup dates',
  refund_cutoff: 'Refund cutoff'
};

export const SAMPLE_RUNNER = {
  first_name: 'Baja', last_name: 'Blast', code: 'TB-SAMPLE', shirt_size: 'M', shirt_color: 'Purple'
};

const pattern = /\{([^{}\n]*)\}/g;

/** Anything in {braces} that isn't a placeholder, so a typo is caught before a runner sees it. */
export const unknownPlaceholders = (text) =>
  [...text.matchAll(pattern)].filter(([, name]) => !Object.hasOwn(PLACEHOLDERS, name)).map(([match]) => match);

export function fillEmail({ subject, body }, runner, settings) {
  const values = {
    first_name: runner.first_name,
    last_name: runner.last_name,
    code: runner.code,
    shirt: [runner.shirt_size, runner.shirt_color].filter(Boolean).join(', '),
    year: settings.year,
    race_date: settings.race_date,
    start_time: settings.start_time,
    packet_pickup: settings.packet_pickup,
    refund_cutoff: settings.refund_cutoff
  };
  const fill = (text) => text.replace(pattern, (match, name) => (Object.hasOwn(values, name) ? values[name] : match));
  return { subject: fill(subject).replace(/\s+/g, ' ').trim(), text: fill(body) };
}
