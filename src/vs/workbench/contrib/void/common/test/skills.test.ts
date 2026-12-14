/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Apache Source Code License. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

// Skill file parsing and naming. The prompt builder and the `load_skill` tool read
// the same rules from here, because they used to disagree: the index advertised a
// skill by its frontmatter name while the loader looked that name up as a path.
//
//   npm run test-node

import assert from 'assert';
import {
	formatSkillsIndex,
	parseSkillFrontmatter,
	pickSkillByName,
	skillBodyOf,
	skillNameFromEntry,
} from '../skills.js';

const withFrontmatter = (frontmatter: string, body = 'instructions') => `---\n${frontmatter}\n---\n${body}\n`

suite('Skills', () => {

	test('frontmatter supplies name and description, quoted or bare', () => {
		const bare = parseSkillFrontmatter(withFrontmatter('name: react-debugging\ndescription: Debug React state'))
		assert.deepStrictEqual(bare, { name: 'react-debugging', description: 'Debug React state' });

		// The quotes are YAML syntax, not part of the name: keeping them was one way
		// an advertised skill became unloadable.
		const quoted = parseSkillFrontmatter(withFrontmatter('name: "my skill"\ndescription: \'single quoted\''))
		assert.deepStrictEqual(quoted, { name: 'my skill', description: 'single quoted' });
	})

	test('no frontmatter is not an error', () => {
		assert.deepStrictEqual(parseSkillFrontmatter('# just a body\n'), { name: null, description: null });
		assert.deepStrictEqual(parseSkillFrontmatter(''), { name: null, description: null });
		// A frontmatter block that never closes is body text, not a partial parse.
		assert.deepStrictEqual(parseSkillFrontmatter('---\nname: unclosed\n'), { name: null, description: null });
	})

	test('frontmatter is tolerated with CRLF line endings and trailing spaces', () => {
		const parsed = parseSkillFrontmatter('--- \r\nname: windows-skill \r\ndescription: fine \r\n--- \r\nbody\r\n')
		assert.deepStrictEqual(parsed, { name: 'windows-skill', description: 'fine' });
	})

	test('the name comes from frontmatter when present, else from the entry', () => {
		const named = { name: 'ignored', description: null };
		assert.strictEqual(skillNameFromEntry({ name: 'dir-name', isDirectory: true }, named), 'ignored');
		assert.strictEqual(skillNameFromEntry({ name: 'file-name.md', isDirectory: false }, named), 'ignored');

		const unnamed = { name: null, description: null };
		assert.strictEqual(skillNameFromEntry({ name: 'dir-name', isDirectory: true }, unnamed), 'dir-name');
		assert.strictEqual(skillNameFromEntry({ name: 'flat-skill.md', isDirectory: false }, unnamed), 'flat-skill');
	})

	test('the body is the file without its frontmatter', () => {
		assert.strictEqual(skillBodyOf(withFrontmatter('name: x', 'step one\nstep two')), 'step one\nstep two');
		assert.strictEqual(skillBodyOf('no frontmatter here'), 'no frontmatter here');
	})

	test('the index sorts by name so two scans of one directory are byte-identical', () => {
		const items = [
			{ name: 'zeta', description: 'last' },
			{ name: 'alpha', description: '' },
			{ name: 'middle', description: 'has one' },
		];
		const index = formatSkillsIndex(items);
		const lines = index.split('\n');
		assert.strictEqual(lines[0], 'AVAILABLE SKILLS (call the load_skill tool with the skill name to load full instructions — do not use read_file to read skill files directly):');
		assert.deepStrictEqual(lines.slice(1), ['- alpha', '- middle: has one', '- zeta: last']);
		// Order in equals order out, which is what makes it safe to freeze.
		assert.strictEqual(formatSkillsIndex([...items].reverse()), index);
		assert.strictEqual(formatSkillsIndex([]), '');
	})

	test('a requested name resolves against the advertised names', () => {
		const items = [{ name: 'alpha' }, { name: 'beta' }];
		assert.strictEqual(pickSkillByName('beta', items)?.name, 'beta');
		assert.strictEqual(pickSkillByName('Beta', items), undefined);
		assert.strictEqual(pickSkillByName('missing', items), undefined);
	})
});
