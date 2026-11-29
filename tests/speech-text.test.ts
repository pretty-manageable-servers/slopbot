import assert from 'node:assert/strict';
import { test } from 'node:test';
import { speechText } from '../src/speech-text.js';

const cases: [string, string][] = [
  ['$14.50', 'fourteen dollars and fifty cents'],
  ['$129.99', 'one hundred twenty-nine dollars and ninety-nine cents'],
  ['$5', 'five dollars'],
  ['$1', 'one dollar'],
  ['$1,200', 'one thousand two hundred dollars'],
  ['796%', 'seven hundred ninety-six percent'],
  ['3.5%', 'three point five percent'],
  ['3.2', 'three point two'],
  ['0.05', 'zero point zero five'],
  ['14th', 'fourteenth'],
  ['1st', 'first'],
  ['22nd', 'twenty-second'],
  ['20th', 'twentieth'],
  ['1,234,567', 'one million two hundred thirty-four thousand five hundred sixty-seven'],
  ['3.2 TB', 'three point two terabytes'],
  ['3.2TB', 'three point two terabytes'],
  ['250 ms', 'two hundred fifty milliseconds'],
  ['1 GiB', 'one gibibyte'],
  ['2.4 GHz', 'two point four gigahertz'],
  ['999,999,999,999,999 KB', 'nine hundred ninety-nine trillion nine hundred ninety-nine billion nine hundred ninety-nine million nine hundred ninety-nine thousand nine hundred ninety-nine kilobytes'],
];

test('speechText writes currency, percent, decimals, ordinals, commas and units as words', () => {
  for (const [input, expected] of cases) assert.equal(speechText(input), expected, input);
  assert.equal(speechText('It cost $129.99, or 3.5% more (3.2 TB).'), 'It cost one hundred twenty-nine dollars and ninety-nine cents, or three point five percent more (three point two terabytes).');
});

test('speechText leaves plain integers, versions, IPs, times and identifiers alone', () => {
  for (const input of ['port 8080', '2 PM', 'v1.37.2', '10.10.0.200', 'at 4:00', 'k3s', 'gfx1151', 'sha-1202ed3', 'in 2024.', '1000000000000000 KB', '$1.234', '$5 TB'])
    assert.equal(speechText(input), input, input);
});
