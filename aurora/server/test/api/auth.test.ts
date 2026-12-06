// S3 (HTTP API): the real Express app, the real routes, the real authentication middleware, the
// real migrations — over a database this file owns and gives back when it finishes.
//
// This is also the test that proves the harness works end to end: without a token a protected
// route is refused; a token from a real login is accepted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { useTestApi } from '../harness.ts';

const api = await useTestApi();

const patient = { name: 'Harness Patient', email: 'harness@example.com', password: 'harness123' };

test('a protected route refuses a request with no token', async () => {
  const res = await api.request.get('/api/auth/me');

  assert.equal(res.status, 401);
  assert.deepEqual(res.body, { error: 'Please log in first' });
});

test('a protected route refuses a token that was not issued by this app', async () => {
  const res = await api.request.get('/api/auth/me').set('Authorization', 'Bearer not-a-real-token');

  assert.equal(res.status, 401);
});

test('a token from a real login is accepted', async () => {
  const registered = await api.request.post('/api/auth/register').send(patient);
  assert.equal(registered.status, 201);

  const login = await api.request.post('/api/auth/login').send({
    email: patient.email,
    password: patient.password,
  });
  assert.equal(login.status, 200);
  assert.equal(typeof login.body.token, 'string');

  const me = await api.request.get('/api/auth/me').set('Authorization', `Bearer ${login.body.token}`);
  assert.equal(me.status, 200);
  assert.equal(me.body.email, patient.email);
  assert.equal(me.body.name, patient.name);
  assert.equal(me.body.role, 'patient');
});

test('a login with the wrong password is refused', async () => {
  const res = await api.request.post('/api/auth/login').send({
    email: patient.email,
    password: 'the-wrong-password',
  });

  assert.equal(res.status, 401);
  assert.deepEqual(res.body, { error: 'Wrong email or password' });
});
