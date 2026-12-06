// Adds the sample data. The tables have to exist first: the server creates them when it starts, or
// "npm run db:migrate" does it without starting it.
//   npm run db:seed   -> add sample data (skipped if users already exist)
//   npm run db:reset  -> DELETE all data and add the sample data again
import bcrypt from 'bcryptjs';
import { count, sql } from 'drizzle-orm';
import { config } from '../config.ts';
import { db, pool } from './index.ts';
import {
  appointments,
  dentists,
  inventoryItems,
  inventoryTransactions,
  notifications,
  patientRecords,
  schedules,
  services,
  toothFindings,
  treatmentPlanItems,
  treatmentPlans,
  treatmentRecords,
  users,
  type Role,
} from './schema.ts';
import { clinicToday, toTime } from '../utils.ts';

// Every date below is a clinic day, not a host day: it is built from the clinic's today at noon UTC,
// so adding days cannot cross a host midnight or a daylight-saving boundary.
function clinicDay(offset: number) {
  const [year, month, day] = clinicToday().split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + offset, 12));
}

function ymd(date: Date) {
  return date.toISOString().slice(0, 10);
}

async function main() {
  if (!config.databaseUrl) throw new Error('DATABASE_URL is not set in server/.env');

  if (process.argv.includes('--reset')) {
    // users, services and inventory items are the roots; CASCADE empties the tables that point at them
    await db.execute(sql`TRUNCATE ${users}, ${services}, ${inventoryItems} RESTART IDENTITY CASCADE`);
    console.log('Deleted all data.');
  }

  const [{ n }] = await db.select({ n: count() }).from(users);
  if (n > 0) {
    console.log('Database already has data, so sample data was skipped.');
    console.log('(Use "npm run db:reset" if you want to start over.)');
    return;
  }

  // ---- sample users ----
  const hash = (pw: string) => bcrypt.hashSync(pw, 10);
  const addUser = async (name: string, email: string, pw: string, phone: string, role: Role) => {
    const [u] = await db
      .insert(users)
      .values({ name, email, password_hash: hash(pw), phone, role })
      .returning({ user_id: users.user_id });
    return u.user_id;
  };

  const adminId = await addUser('Clinic Admin', 'admin@clinic.com', 'admin123', '0917-000-0001', 'admin');
  await addUser('Rina Reception', 'reception@clinic.com', 'staff123', '0917-000-0004', 'receptionist');
  await addUser('Ben Assistant', 'assistant@clinic.com', 'staff123', '0917-000-0005', 'assistant');
  const pedroId = await addUser('Pedro Dela Cruz', 'patient@example.com', 'patient123', '0917-000-0002', 'patient');
  const leaId = await addUser('Lea Mercado', 'lea@example.com', 'patient123', '0917-000-0003', 'patient');
  const marcoId = await addUser('Marco Villanueva', 'marco@example.com', 'patient123', '0917-000-0006', 'patient');

  const dentistsData = [
    ['Dr. Maria Santos', 'santos@clinic.com', 'General Dentistry'],
    ['Dr. Juan Reyes', 'reyes@clinic.com', 'Orthodontics'],
    ['Dr. Ana Cruz', 'cruz@clinic.com', 'Pediatric Dentistry'],
  ];
  const dentistIds: number[] = [];
  for (const [name, email, specialization] of dentistsData) {
    const userId = await addUser(name, email, 'dentist123', '0917-000-1000', 'dentist');
    const [d] = await db
      .insert(dentists)
      .values({ user_id: userId, specialization })
      .returning({ dentist_id: dentists.dentist_id });
    dentistIds.push(d.dentist_id);
  }

  // ---- sample services ----
  const serviceIds = await db.insert(services).values([
    { name: 'Consultation', duration_minutes: 30, price: 500 },
    { name: 'Teeth Cleaning', duration_minutes: 30, price: 800 },
    { name: 'Tooth Extraction', duration_minutes: 30, price: 1000 },
    { name: 'Dental Filling', duration_minutes: 30, price: 1200 },
    { name: 'Braces Adjustment', duration_minutes: 30, price: 1500 },
  ]).returning({ service_id: services.service_id });

  // ---- sample schedule: next 14 days, weekdays, 9-12 and 1-4 (30-minute slots) ----
  const rows: (typeof schedules.$inferInsert)[] = [];
  for (let day = 1; day <= 14; day++) {
    const d = clinicDay(day);
    if (d.getUTCDay() === 0 || d.getUTCDay() === 6) continue; // skip Sat/Sun
    const date = ymd(d);
    for (const dentistId of dentistIds) {
      for (const [from, to] of [[9, 12], [13, 16]]) {
        for (let m = from * 60; m < to * 60; m += 30) {
          rows.push({ dentist_id: dentistId, schedule_date: date, start_time: toTime(m), end_time: toTime(m + 30) });
        }
      }
    }
  }
  await db.insert(schedules).values(rows);

  // ---- sample clinic history ----
  const daysAgo = (n: number) => clinicDay(-n);
  const santos = dentistIds[0];
  const [consultation, cleaning, extraction, filling] = serviceIds.map((s) => s.service_id);
  const santosUser = (await db.select({ user_id: dentists.user_id }).from(dentists).where(sql`${dentists.dentist_id} = ${santos}`))[0].user_id;

  // books a (past or today's) slot directly, without the booking rules
  async function visit(patientId: number, dentistId: number, date: Date, start: string, serviceId: number, status: 'Done' | 'Confirmed' | 'Checked In', extra = {}) {
    const startMin = +start.slice(0, 2) * 60 + +start.slice(3, 5);
    const [slot] = await db
      .insert(schedules)
      .values({ dentist_id: dentistId, schedule_date: ymd(date), start_time: toTime(startMin), end_time: toTime(startMin + 30), status: 'Booked' })
      .returning({ schedule_id: schedules.schedule_id });
    const [appt] = await db
      .insert(appointments)
      .values({ patient_id: patientId, schedule_id: slot.schedule_id, service_id: serviceId, status, ...extra })
      .returning({ appointment_id: appointments.appointment_id });
    return appt.appointment_id;
  }

  // Pedro: cleaning with Dr. Santos a week ago, a full odontogram, one approved and one proposed plan
  const pedroVisit = await visit(pedroId, santos, daysAgo(7), '10:00', cleaning, 'Done');
  await db.insert(patientRecords).values({
    patient_id: pedroId,
    birth_date: '1995-03-12',
    sex: 'Male',
    blood_type: 'O+',
    address: '12 Osmeña Blvd, Cebu City',
    emergency_contact_name: 'Rosa Dela Cruz (mother)',
    emergency_contact_phone: '0917-000-0099',
    allergies: 'Penicillin',
    medical_conditions: 'Mild asthma',
    medications: 'Salbutamol inhaler as needed',
  });
  await db.insert(treatmentRecords).values({
    patient_id: pedroId,
    appointment_id: pedroVisit,
    dentist_id: santos,
    visit_date: ymd(daysAgo(7)),
    teeth: '16, 36, 46',
    chief_complaint: 'Bleeding gums when brushing; sensitivity on the upper right.',
    findings: 'Plaque and calculus on the lower molars. Cavity on the biting surface of 16. Old filling on 36 is worn.',
    diagnosis: 'Mild gingivitis. Dental caries on 16.',
    treatment: 'Scaling and polishing. Showed proper flossing.',
    consent_given: true,
    post_op_notes: 'Slight gum bleeding after scaling, stopped before leaving.',
    aftercare: 'Rinse with warm salt water twice a day for 3 days. Floss daily.',
    notes: 'Filling for 16 and 36 planned (see treatment plan).',
  });
  const when = (n: number) => daysAgo(n).toISOString();
  await db.insert(toothFindings).values([
    { patient_id: pedroId, tooth: 36, condition: 'Caries', surfaces: 'MO', notes: 'First seen', dentist_id: santos, created_at: when(700) },
    { patient_id: pedroId, tooth: 36, condition: 'Filled', surfaces: 'MO', notes: 'Composite filling', dentist_id: santos, created_at: when(690) },
    { patient_id: pedroId, tooth: 48, condition: 'Extracted', notes: 'Extracted in 2019', dentist_id: santos, created_at: when(400) },
    { patient_id: pedroId, tooth: 26, condition: 'Crown', dentist_id: santos, created_at: when(300) },
    { patient_id: pedroId, tooth: 46, condition: 'Root Canal', dentist_id: santos, created_at: when(300) },
    { patient_id: pedroId, tooth: 16, condition: 'Caries', surfaces: 'O', notes: 'Small cavity', dentist_id: santos, created_at: when(7) },
    { patient_id: pedroId, tooth: 38, condition: 'Impacted', notes: 'Partly erupted, seen on X-ray', dentist_id: santos, created_at: when(7) },
  ]);
  const [approved] = await db
    .insert(treatmentPlans)
    .values({ patient_id: pedroId, dentist_id: santos, diagnosis: 'Caries on 16, worn filling on 36', status: 'Approved', decided_at: when(7), created_at: when(7), decision_note: 'Agreed at the clinic' })
    .returning({ plan_id: treatmentPlans.plan_id });
  const [proposed] = await db
    .insert(treatmentPlans)
    .values({ patient_id: pedroId, dentist_id: santos, diagnosis: 'Impacted wisdom tooth 38', notes: 'Removal recommended before it pushes on 37.', created_at: when(7) })
    .returning({ plan_id: treatmentPlans.plan_id });
  await db.insert(treatmentPlanItems).values([
    { plan_id: approved.plan_id, service_id: filling, tooth: 16, price: 1200 },
    { plan_id: approved.plan_id, service_id: filling, tooth: 36, price: 1200 },
    { plan_id: proposed.plan_id, service_id: consultation, price: 500 },
    { plan_id: proposed.plan_id, service_id: extraction, tooth: 38, price: 1000 },
  ]);

  // Marco: seen 3 weeks ago, the dentist asked for a follow-up that nobody has booked yet
  const marcoVisit = await visit(marcoId, dentistIds[1], daysAgo(21), '14:00', consultation, 'Done');
  await db.insert(treatmentRecords).values({
    patient_id: marcoId,
    appointment_id: marcoVisit,
    dentist_id: dentistIds[1],
    visit_date: ymd(daysAgo(21)),
    chief_complaint: 'Wants to straighten the front teeth.',
    findings: 'Crowding of the lower incisors.',
    diagnosis: 'Mild crowding, lower arch.',
    follow_up_date: ymd(daysAgo(-5)),
    notes: 'Come back for impressions and a braces plan.',
  });

  // today's queue: Lea is waiting, Pedro is expected next
  await visit(leaId, santos, daysAgo(0), '09:00', consultation, 'Checked In', {
    reason: 'Toothache on the lower left',
    checked_in_at: new Date(Date.now() - 10 * 60000).toISOString(),
  });
  await visit(pedroId, santos, daysAgo(0), '09:30', filling, 'Confirmed', {
    reason: 'Filling for 16 and 36',
    patient_confirmed_at: when(1),
  });

  // ---- sample notifications ----
  await db.insert(notifications).values([
    { user_id: santosUser, message: 'Lea Mercado has checked in and is waiting (09:00, Consultation)', link: '/queue' },
    { user_id: pedroId, message: 'A new treatment plan (estimated ₱1,500) is ready for you to review.', link: '/record' },
  ]);

  // ---- sample inventory (with the starting stock in the history) ----
  const items = [
    { name: 'Lidocaine 2% cartridge', category: 'Anesthetics', unit: 'cartridges', quantity: 40, reorder_level: 20, expiry_date: ymd(daysAgo(-240)) },
    { name: 'Composite resin A2', category: 'Restorative', unit: 'syringes', quantity: 3, reorder_level: 5, expiry_date: ymd(daysAgo(-400)) },
    { name: 'Alginate impression material', category: 'Restorative', unit: 'packs', quantity: 6, reorder_level: 3, expiry_date: ymd(daysAgo(-20)) },
    { name: 'Nitrile gloves (M)', category: 'Protective', unit: 'boxes', quantity: 12, reorder_level: 5, expiry_date: null },
    { name: 'Face masks', category: 'Protective', unit: 'boxes', quantity: 4, reorder_level: 5, expiry_date: null },
    { name: 'Cotton rolls', category: 'Supplies', unit: 'packs', quantity: 30, reorder_level: 10, expiry_date: null },
  ];
  for (const it of items) {
    const [row] = await db.insert(inventoryItems).values(it).returning({ item_id: inventoryItems.item_id });
    await db.insert(inventoryTransactions).values({ item_id: row.item_id, change: it.quantity, quantity_after: it.quantity, reason: 'Stock In', note: 'Starting stock', user_id: adminId });
  }

  console.log(`Sample data added (${rows.length} open time slots).`);
  console.log('\nDemo logins:');
  console.log('  Admin        admin@clinic.com      / admin123');
  console.log('  Receptionist reception@clinic.com  / staff123');
  console.log('  Assistant    assistant@clinic.com  / staff123');
  console.log('  Dentist      santos@clinic.com     / dentist123  (also reyes@, cruz@)');
  console.log('  Patient      patient@example.com   / patient123  (also lea@, marco@example.com)');
}

try {
  await main();
} catch (err) {
  console.error('\nSeeding failed:', (err as Error).message);
  console.error('Is PostgreSQL running, is DATABASE_URL in server/.env correct, and are the tables there');
  console.error('(the server creates them when it starts, or run "npm run db:migrate" without starting it)?');
  process.exitCode = 1;
} finally {
  await pool.end();
}
