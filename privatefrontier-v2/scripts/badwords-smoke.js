// Bad names and words: slurs and very bad words are blocked even when disguised, and
// innocent names that only contain the same letters stay allowed.
const assert = require('assert');
const { badName, maskText } = require('../lib/badwords');

const blocked = ['nigger', 'N1GG@', 'n.i.g.g.a', 'niggas', 'xXniggerXx', 'f4gg0t', 'F.A.G.G.O.T', 'faggot_99', 'xX_Hitler_Xx', 'fuuuuck', 'FuckYou', 'motherfucker',
  'kys', 'rape', 'i love sex', 'pedophile', 'retard', 'b1tch', 'whore', 'cunt', 'shit', 'porn_king', 'killyourself'];
const allowed = ['bigblackdude', 'Niger', 'Nigeria', 'Snigger', 'Scunthorpe', 'grape', 'cockpit', 'analyst', 'Assassin', 'peacock', 'Dickens', 'Sussex',
  'Vortex', 'JinxBlox', 'BlackKnight', 'Shitake', 'classic', 'therapist', 'Night_Ninja', 'Penistone', 'Raccoon', 'Cumberland', 'Hancock', 'Arsenal', 'Spicer', 'Matsuda'];
for (const n of blocked) assert.ok(badName(n), 'should be blocked: ' + n);
for (const n of allowed) assert.ok(!badName(n), 'should be allowed: ' + n);
assert.equal(maskText('gg you nigger, nice grape'), 'gg you ******, nice grape');
assert.equal(maskText('good game'), 'good game');
console.log('Bad words smoke test passed (' + blocked.length + ' blocked, ' + allowed.length + ' allowed)');
