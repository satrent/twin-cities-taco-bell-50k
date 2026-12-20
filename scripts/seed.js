// Fills the database with made-up runners so the admin screens have something to show.
// Every name is invented and every email is at example.com. Clear with: npm run reset
import { db, getSettings } from '../db.js';

if (process.env.NODE_ENV === 'production') {
  console.error('Refusing to run against the live site (NODE_ENV=production).');
  process.exit(1);
}

const first = ['Avery', 'Jordan', 'Riley', 'Casey', 'Morgan', 'Quinn', 'Sam', 'Taylor', 'Drew', 'Jamie', 'Reese', 'Skyler', 'Parker', 'Emerson', 'Rowan', 'Dakota', 'Hayden', 'Sage', 'Blake', 'Cameron'];
const last = ['Nacho', 'Chalupa', 'Gordita', 'Baja', 'Fiesta', 'Volcano', 'Quesada', 'Mexi', 'Melt', 'Salsa', 'Verde', 'Crunch', 'Rollup', 'Tostada', 'Picante'];
const towns = [['Minneapolis', 'MN', '55401'], ['St. Paul', 'MN', '55102'], ['Bloomington', 'MN', '55420'], ['Duluth', 'MN', '55802'], ['Madison', 'WI', '53703'], ['Fargo', 'ND', '58102'], ['Anchorage', 'AK', '99501'], ['Oakdale', 'MN', '55128'], ['Richfield', 'MN', '55423'], ['Edina', 'MN', '55424']];
const streets = ['Lyndale Ave S', 'Grand Ave', 'Hennepin Ave', 'Snelling Ave', 'Penn Ave S', 'University Ave'];
const bibNames = ['The Bean Machine', 'Body by Taco Bell', 'Crunchwrap Supreme', 'Baja Blast', 'Hot Sauce Hustle'];
const heard = ['A friend', 'Instagram', 'Ran it last year', 'Running club', 'Facebook'];
const why = ["I'm a Taco Bell fanatic, and this is on my bucket list.", 'Celebrating a big birthday with friends.', 'My running club dared me.', 'For the animals and the chalupas.'];
const times = ['5:00', '5:30', '6:00', '6:30', '7:00', '7:30', '8:00', '8:30', '9:00', '10:00', '11:00'];
const weighted = (pairs) => {
  let roll = Math.random() * pairs.reduce((sum, [, w]) => sum + w, 0);
  for (const [value, w] of pairs) if ((roll -= w) <= 0) return value;
  return pairs[0][0];
};
const pick = (list) => list[Math.floor(Math.random() * list.length)];
const phone = () => `651-555-01${String(Math.floor(Math.random() * 100)).padStart(2, '0')}`;

const year = Number(getSettings().year);
const insert = db.prepare(`
  INSERT OR IGNORE INTO registrations
    (code, year, first_name, last_name, email, phone, street, city, state, zip, category, shirt_size, shirt_color,
     bib_name, bib_request, finish_estimate, heard_about, why_running, runner_notes, emergency_name, emergency_phone,
     waiver_signature, waiver_signed_at, payment_sent, status, paid, packet_picked_up, bib, created_at, diet)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '')
`);

const COUNT = 68;
for (let i = 0; i < COUNT; i++) {
  const f = first[i % first.length];
  const l = last[i % last.length];
  const created = new Date(Date.now() - Math.random() * 21 * 86400000).toISOString();
  const status = i < 62 ? 'registered' : 'cancelled';
  const paid = status === 'registered' && Math.random() < 0.8 ? 1 : 0;
  const [city, state, zip] = pick(towns);
  insert.run(
    `TB-DEMO${String(i).padStart(2, '0')}`, year, f, l, `${f}.${l}.${i}@example.com`.toLowerCase(), phone(),
    `${100 + i * 37} ${pick(streets)}`, city, state, zip,
    weighted([['Female', 45], ['Male', 40], ['Non-binary', 6], ['Prefer not to say', 9]]),
    weighted([['XS', 4], ['S', 14], ['M', 26], ['L', 24], ['XL', 12], ['XXL', 5], ['XXXL', 1]]),
    weighted([['Purple', 60], ['Black', 40]]),
    i % 3 === 0 ? pick(bibNames) : f, i % 9 === 0 ? String(1000 + i) : '', pick(times), pick(heard), pick(why),
    i % 17 === 0 ? 'Handcycling the course!' : '',
    `${pick(first)} ${l}`, phone(), `${f} ${l}`, created, status === 'registered' ? 1 : 0, status, paid,
    paid && Math.random() < 0.15 ? 1 : 0, status === 'registered' ? String(i + 1) : '', created
  );
}

const waitlist = db.prepare('INSERT OR IGNORE INTO waitlist (year, first_name, last_name, email, created_at) VALUES (?, ?, ?, ?, ?)');
for (let i = 0; i < 6; i++) {
  const [f, l] = [pick(first), pick(last)];
  waitlist.run(year, f, l, `waiting.${i}@example.com`, new Date(Date.now() - (6 - i) * 86400000).toISOString());
}

const notify = db.prepare('INSERT OR IGNORE INTO notify_list (name, first_name, last_name, email, created_at) VALUES (?, ?, ?, ?, ?)');
for (let i = 0; i < 23; i++) {
  const [f, l] = [pick(first), pick(last)];
  notify.run(`${f} ${l}`, f, l, `hopeful.${i}@example.com`, new Date(Date.now() - Math.random() * 90 * 86400000).toISOString());
}
const n = db.prepare('SELECT COUNT(*) AS n FROM registrations').get().n;
console.log(`Demo data ready: ${n} registrations. Clear with: npm run reset`);
