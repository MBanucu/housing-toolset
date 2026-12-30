import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validTimestamp } from '../../src/platforms/wg-gesucht/messages.ts';

test('WG-Gesucht validTimestamp accepts fresh relative labels', () => {
	assert.equal(validTimestamp('vor 3 Sekunden'), true);
	assert.equal(validTimestamp('vor 1 Sekunde'), true);
	assert.equal(validTimestamp('gerade eben'), true);
	assert.equal(validTimestamp('vor 5 Minuten'), true);
	assert.equal(validTimestamp('vor 2 Stunden'), true);
});

test('WG-Gesucht validTimestamp rejects unknown labels', () => {
	assert.equal(validTimestamp('irgendwann'), false);
	assert.equal(validTimestamp(''), false);
});