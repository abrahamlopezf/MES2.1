'use strict';

const crypto = require('node:crypto');

const CHARACTER_GROUPS = Object.freeze([
  'abcdefghjkmnpqrstuvwxyz',
  'ABCDEFGHJKMNPQRSTUVWXYZ',
  '23456789',
  '!@#$%&*+-_=?',
]);
const ALL_CHARACTERS = CHARACTER_GROUPS.join('');

function generateTemporaryPassword(length = 24) {
  if (!Number.isInteger(length) || length < CHARACTER_GROUPS.length || length > 100) {
    throw new RangeError('Temporary password length must be an integer from 4 to 100.');
  }
  const characters = CHARACTER_GROUPS.map((group) => group[crypto.randomInt(group.length)]);
  while (characters.length < length) {
    characters.push(ALL_CHARACTERS[crypto.randomInt(ALL_CHARACTERS.length)]);
  }
  for (let index = characters.length - 1; index > 0; index -= 1) {
    const swapIndex = crypto.randomInt(index + 1);
    [characters[index], characters[swapIndex]] = [characters[swapIndex], characters[index]];
  }
  return characters.join('');
}

module.exports = { generateTemporaryPassword };
