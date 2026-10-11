// Bad names and words: slurs and very bad words are blocked even when disguised, and
// innocent names that only contain the same letters stay allowed.
const assert = require('assert');
const { badName, maskText, looksLikeStaff } = require('../lib/badwords');

const blocked = ['nigger', 'N1GG@', 'n.i.g.g.a', 'niggas', 'xXniggerXx', 'f4gg0t', 'F.A.G.G.O.T', 'faggot_99', 'xX_Hitler_Xx', 'fuuuuck', 'FuckYou', 'motherfucker',
  'kys', 'rape', 'i love sex', 'pedophile', 'retard', 'b1tch', 'whore', 'cunt', 'shit', 'porn_king', 'killyourself'];
const allowed = ['bigblackdude', 'Niger', 'Nigeria', 'Snigger', 'Scunthorpe', 'grape', 'cockpit', 'analyst', 'Assassin', 'peacock', 'Dickens', 'Sussex',
  'Vortex', 'JinxBlox', 'BlackKnight', 'Shitake', 'classic', 'therapist', 'Night_Ninja', 'Penistone', 'Raccoon', 'Cumberland', 'Hancock', 'Arsenal', 'Spicer', 'Matsuda'];
// Whole words written with separators, and stretched words that have a double letter.
blocked.push('f.a.g', 'c.u.n.t', 's.h.i.t', 'd_i_c_k', 'r-a-p-e', 'k.i.k.e', 'n.a.z.i', 'k y s', 'c_u_n_t_99', 'A.S.S', 'xx c.u.n.t xx',
  'asssss', 'boooobs', 'asssshole', 'cooons', 'trannny', 'shiiiit', 'cuuunt');
// Innocent words and names, including ones that share letters with a whole word once doubled
// letters are written once ("as", "Bobs", "con") or that use initials and dots.
allowed.push('class', 'assassin', 'passage', 'cocktail', 'Bass', 'Glass', 'Compass', 'Embassy', 'Molasses', 'Sassy', 'Asset', 'Cassie',
  'Bobs', 'Bob', 'Con', 'Comic Con', 'Known as Bob', 'as', 'Ana L', 'Tit for Tat', 'Coonan', 'Booboo', 'Gooey', 'Pakistan', 'Middlesex', 'Titus',
  'Uranus', 'Richard', 'Shiitake', 'Cucumber', 'Nigel', 'Kyson', 'J.R.R. Tolkien', 'A.S.A.P', 'U.S.S. Enterprise', 'N.A.S.A', 'D.J. Snake', 'Mr. T', 'T J Miller', 'e.g.', 'a.m.');
for (const n of blocked) assert.ok(badName(n), 'should be blocked: ' + n);
for (const n of allowed) assert.ok(!badName(n), 'should be allowed: ' + n);
assert.equal(maskText('gg you nigger, nice grape'), 'gg you ******, nice grape');
assert.equal(maskText('good game'), 'good game');
assert.equal(maskText('you are a c.u.n.t and a f.a.g, s.h.i.t player'), 'you are a ******* and a *****, ******* player');
assert.equal(maskText('gg, e.g. the A.S.A.P class at 4-5 p.m.'), 'gg, e.g. the A.S.A.P class at 4-5 p.m.');

// Display names that pose as staff or TokenBlox, also behind leetspeak and look-alike letters.
const staffLike = ['Admin', 'Owner', 'Adm1n', '0wner', 'Supp0rt', '\u0410dmin', 'T0kenBlox Staff', 'M0derator', 'ADMlN', '\u00c1dmin', '\uff21dmin', 'adrnin', '0vvner', '5taff', 'Sy5tem', 'T0kenB1ox', 'M\u03bfd'];
const notStaff = ['Vortex', 'Jinx', 'Kaiju', 'Nyx', 'Lily', 'Ollie', 'Super', 'Stuff', 'Admiral', 'Owen', 'Bob', 'Sam'];
for (const n of staffLike) assert.ok(looksLikeStaff(n), 'should look like staff: ' + n);
for (const n of notStaff) assert.ok(!looksLikeStaff(n), 'should not look like staff: ' + n);
console.log('Bad words smoke test passed (' + blocked.length + ' blocked, ' + allowed.length + ' allowed, ' + staffLike.length + ' staff look-alikes)');
