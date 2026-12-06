// S1, the preserving half: the Google event body the seam hands to `events.insert` is the same body
// the app sent before the seam existed. The expectation is hand-written from the old code — summary,
// four description lines, clinic timezone — so it cannot drift with the implementation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { eventPayload, type CalendarAppointment } from '../../src/calendar.ts';

const appointment: CalendarAppointment = {
  appointmentId: 42,
  date: '2099-06-01',
  startTime: '09:00:00',
  endTime: '09:30:00',
  patientName: 'Pia Patient',
  patientPhone: '+63 917 000 0000',
  doctorName: 'Dr. Dela Cruz',
  serviceName: 'Teeth Cleaning',
};

test('the Google event body names the service and patient, and carries the four description lines', () => {
  assert.deepEqual(eventPayload(appointment), {
    summary: 'Teeth Cleaning - Pia Patient',
    description: [
      'Appointment #42',
      'Patient: Pia Patient (+63 917 000 0000)',
      'Dentist: Dr. Dela Cruz',
      'Service: Teeth Cleaning',
    ].join('\n'),
    start: { dateTime: '2099-06-01T09:00:00', timeZone: 'Asia/Manila' },
    end: { dateTime: '2099-06-01T09:30:00', timeZone: 'Asia/Manila' },
  });
});

test('a patient with no phone number gets no empty parentheses', () => {
  const payload = eventPayload({ ...appointment, patientPhone: null });

  assert.equal(payload.description.split('\n')[1], 'Patient: Pia Patient');
});
