// Adds the sample data. Run "npm run db:migrate" first so the tables exist.
//   npm run db:seed   -> add sample data (skipped if users already exist)
//   npm run db:reset  -> DELETE all data and add the sample data again
import bcrypt from 'bcryptjs';
import { count, sql } from 'drizzle-orm';
import { config } from '../config.ts';
import { db, pool } from './index.ts';
import { appointments, dentists, patientRecords, schedules, services, treatmentRecords, users } from './schema.ts';
import { toTime } from '../utils.ts';

function ymd(date: Date) {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
}

async function main() {
  if (!config.databaseUrl) throw new Error('DATABASE_URL is not set in server/.env');

  if (process.argv.includes('--reset')) {
    // users and services are the roots; CASCADE empties the tables that point at them
    await db.execute(sql`TRUNCATE ${users}, ${services} RESTART IDENTITY CASCADE`);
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
  const addUser = async (name: string, email: string, pw: string, phone: string, role: 'patient' | 'dentist' | 'admin') => {
    const [u] = await db
      .insert(users)
      .values({ name, email, password_hash: hash(pw), phone, role })
      .returning({ user_id: users.user_id });
    return u.user_id;
  };

  await addUser('Clinic Admin', 'admin@clinic.com', 'admin123', '0917-000-0001', 'admin');
  const pedroId = await addUser('Pedro Dela Cruz', 'patient@example.com', 'patient123', '0917-000-0002', 'patient');
  await addUser('Lea Mercado', 'lea@example.com', 'patient123', '0917-000-0003', 'patient');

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
    const d = new Date();
    d.setDate(d.getDate() + day);
    if (d.getDay() === 0 || d.getDay() === 6) continue; // skip Sat/Sun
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

  // ---- sample EMR: Pedro had a cleaning with Dr. Santos a week ago ----
  const lastWeek = new Date();
  lastWeek.setDate(lastWeek.getDate() - 7);
  const [pastSlot] = await db
    .insert(schedules)
    .values({ dentist_id: dentistIds[0], schedule_date: ymd(lastWeek), start_time: '10:00:00', end_time: '10:30:00', status: 'Booked' })
    .returning({ schedule_id: schedules.schedule_id });
  const [pastAppt] = await db
    .insert(appointments)
    .values({ patient_id: pedroId, schedule_id: pastSlot.schedule_id, service_id: serviceIds[1].service_id, status: 'Done' })
    .returning({ appointment_id: appointments.appointment_id });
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
    appointment_id: pastAppt.appointment_id,
    dentist_id: dentistIds[0],
    visit_date: ymd(lastWeek),
    teeth: '36, 46',
    diagnosis: 'Plaque and mild gingivitis on the lower molars.',
    treatment: 'Scaling and polishing. Showed proper flossing.',
    notes: 'Come back in 6 months for the next cleaning.',
  });

  console.log(`Sample data added (${rows.length} open time slots).`);
  console.log('\nDemo logins:');
  console.log('  Admin   admin@clinic.com     / admin123');
  console.log('  Dentist santos@clinic.com    / dentist123  (also reyes@, cruz@)');
  console.log('  Patient patient@example.com  / patient123');
}

try {
  await main();
} catch (err) {
  console.error('\nSeeding failed:', (err as Error).message);
  console.error('Is PostgreSQL running, is DATABASE_URL in server/.env correct, and did you run "npm run db:migrate"?');
  process.exitCode = 1;
} finally {
  await pool.end();
}
