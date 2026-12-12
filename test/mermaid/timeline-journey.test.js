//@ts-check
/**
 * Timeline and journey diagrams, read as Mermaid 11.16.1 reads them,
 * printed back, and drawn.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';

import { compileMermaid, parseMermaid, renderMermaid, toMermaid } from '@jarenjs/mermaid';
import { renderToString } from '@jarenjs/view';

const astOf = (/** @type {string} */ source) => parseMermaid(source).ast;
const svgOf = (/** @type {string} */ source) => renderToString(renderMermaid(source));
const layoutOf = (/** @type {string} */ source) => compileMermaid(source).toLayout();
/** A timeline's sections, each as its name and its periods. @param {string} body */
const periods = (body, head = 'timeline') => astOf(`${head}\n${body}`).sections
  .map((/** @type {any} */ s) => [s.name, ...s.periods.map((/** @type {any} */ p) => [p.text, ...p.events])]);
/** A journey's sections, each as its name and its tasks. @param {string} body */
const tasks = (body) => astOf(`journey\n${body}`).sections
  .map((/** @type {any} */ s) => [s.name, ...s.tasks.map((/** @type {any} */ t) => [t.text, t.score, ...t.actors])]);
/** Whether two boxes keep clear of each other. @param {any} a @param {any} b */
const clear = (a, b) => a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y;
const refused = (/** @type {string} */ source, /** @type {number} */ line, /** @type {string} */ said) => assert.throws(() => parseMermaid(source),
  (/** @type {any} */ error) => error.msgid === 'mermaid/parse/line' && error.line === line && error.params.line === said, source);

const HISTORY = 'timeline\n  title History\n  2002 : LinkedIn\n  2004 : Facebook\n       : Google\n  2005 : YouTube : a longer text that has to be wrapped over some lines\n  2007\n';
const INDUSTRY = 'timeline\n  section 17th-20th century\n    Industry 1.0 : Machinery<br>Steam\n    Industry 2.0 : Electricity\n  section 21st century\n    Industry 4.0 : Internet\n  section None yet\n';
const DAY = 'journey\n  title My day\n  section Go to work\n    Make tea: 5: Me\n    Do work: 1: Me, Cat\n    Wait: 3\n  section Go home\n    Sit down: 9: Me\n    Sleep: unknown: Me\n';

describe('a timeline', () => {
  it('reads as Mermaid reads it', () => {
    for (const [body, expected] of /** @type {[string, any[]][]} */ ([
      ['a : x : y\n  : z\nb', [[null, ['a', 'x', 'y', 'z'], ['b']]]],
      ['section S\na : x\nsection T\nsection U : more\nb', [['S', ['a', 'x', 'more']], ['T'], ['U', ['b']]]],
      ['a\nsection S\nb', [[null, ['a']], ['S', ['b']]]],
      // a `:` opens an event before a blank, one inside the event's text does not
      ['a : b:c : at 12:30', [[null, ['a', 'b:c', 'at 12:30']]]],
      // one that ends its line takes the next as its event
      ['a : b :\nc\nd :\ne :\nf', [[null, ['a', 'b', 'c'], ['d', 'e', 'f']]]],
      ['section\n S one\na', [['S one', ['a']]]],
      // an event of blanks is none, and Mermaid reads a line that ends with ':' and no event as none
      ['a :  ', [[null, ['a']]]],
      // a `#` ends a period's text, an entity code aside, and stands in an event's
      ['a # b : c\nd#59;e : f # g\n# h\n%% i', [[null, ['a'], ['d#59;e', 'f # g']]]],
      ['a;b : c;d', [[null, ['a;b', 'c;d']]]],
      ['titled : b\nsections : c', [[null, ['titled', 'b'], ['sections', 'c']]]],
      ['accTitle: T\naccDescr: D\naccDescr {\n x\n}\na : b', [[null, ['a', 'b']]]],
      ['', []],
    ])) {
      assert.deepEqual(periods(body), expected, body);
    }
    assert.deepEqual(periods('b', 'timeline a'), [[null, ['a'], ['b']]]);
    assert.deepEqual(['timeline', 'timeline LR', 'timeline TD', 'timeline td'].map((head) => astOf(`${head}\na`).direction), ['LR', 'LR', 'TD', 'TD']);
    assert.deepEqual(['a', 'title X : y # z\na', 'Title X\na', 'title\nX'].map((body) => astOf(`timeline\n${body}`).title), [null, 'X : y # z', 'X', 'X']);
  });

  it('refuses a line of no period', () => {
    refused('timeline\n\na:b', 3, 'a:b');
    refused('timeline\na : x\n\nb :: c', 4, 'b :: c');
    refused('timeline\n: x   ', 2, ': x');
    refused('timeline\na :', 2, 'a :');
    refused('timeline\na : x :', 2, 'a : x :');
  });

  it('prints back as the tree it came from', () => {
    for (const source of [HISTORY, INDUSTRY, 'timeline TD\ntitle a : b # c\nx#58;y : at 12:30 : z#59;\n#35;hash : #37;\n']) {
      const doc = parseMermaid(source);
      const text = toMermaid(doc);
      assert.deepEqual([parseMermaid(text).ast, toMermaid(parseMermaid(text))], [doc.ast, text], source);
    }
    // a tree of another hand: what a line would read as another thing is coded
    const text = toMermaid(/** @type {any} */ ({ ...parseMermaid('timeline\na'), ast: { title: 'a\nb', direction: 'LR', sections: [
      { name: 'x: y', periods: [{ text: 'title case: #1', events: ['one: two', 'ends:'] }, { text: '%% c', events: [] }, { text: 'Section x', events: [] }, { text: 'accTitle: x', events: [] }] }] } }));
    assert.equal(text, 'timeline\ntitle a<br>b\nsection x#58; y\n#116;itle case#58; #35;1 : one#58; two : ends#58;\n#37;% c\n#83;ection x\naccTitle#58; x\n');
    assert.deepEqual(astOf(text).sections[0].periods.map((/** @type {any} */ p) => p.events.length), [2, 0, 0, 0]);
  });

  it('stands its periods over an axis, each over its own events', () => {
    const { items, events, sections, axis, stems, title, width, height } = layoutOf(HISTORY);
    assert.deepEqual([items.length, events.length, sections.length, stems.length, title.text], [4, 5, 0, 4, 'History']);
    assert.ok(items.every((/** @type {any} */ item) => item.y + item.h < axis.y1) && events.every((/** @type {any} */ event) => event.y > axis.y1));
    assert.deepEqual(events.map((/** @type {any} */ event) => items.findIndex((/** @type {any} */ item) => item.x === event.x)), [0, 1, 1, 2, 2]);
    const boxes = [...items, ...events];
    boxes.forEach((a, i) => boxes.slice(i + 1).forEach((b) => assert.ok(clear(a, b))));
    assert.ok(boxes.every((box) => box.x >= 0 && box.x + box.w <= width && box.y + box.h <= height));
    // a longer text wraps inside its box, which stands as tall as it
    const long = events.at(-1);
    assert.ok(long.lines.length > 1 && long.h > events[0].h && long.w === events[0].w);
    // and each period takes a colour of its own, its events the same
    assert.deepEqual(items.map((/** @type {any} */ item) => item.tone), [0, 1, 2, 3]);
    assert.deepEqual(events.map((/** @type {any} */ event) => event.tone), [0, 1, 1, 2, 2]);
  });

  it('under the boxes of its sections, where it has any', () => {
    const { sections, items, events } = layoutOf(INDUSTRY);
    assert.deepEqual(sections.map((/** @type {any} */ s) => [s.lines.join(' '), s.tone]), [['17th-20th century', 0], ['21st century', 1], ['None yet', 2]]);
    assert.deepEqual([items.map((/** @type {any} */ item) => item.tone), events.map((/** @type {any} */ event) => event.tone)], [[0, 0, 1], [0, 0, 1]]);
    assert.deepEqual([sections[0].x, sections[0].x + sections[0].w], [items[0].x, items[1].x + items[1].w]);
    assert.ok(sections.every((/** @type {any} */ s) => items.every((/** @type {any} */ item) => clear(s, item) && item.y > s.y)));
    assert.deepEqual(events[0].lines, ['Machinery', 'Steam']);
    // what stands before the first section takes no box, its place kept clear
    const mixed = layoutOf('timeline\na : x\nsection S\nb');
    assert.ok(mixed.sections.length === 1 && mixed.sections[0].x === mixed.items[1].x && mixed.items[0].y === mixed.items[1].y);
  });

  it('runs downward in a TD one, its events beside their periods', () => {
    const { sections, items, events, axis, width, height } = layoutOf('timeline TD\nsection A\n one : x : y\n two\nsection B\n three : z');
    assert.equal(axis.x1, axis.x2);
    assert.ok(items.every((/** @type {any} */ item) => item.x + item.w < axis.x1) && events.every((/** @type {any} */ event) => event.x > axis.x1));
    assert.deepEqual([events[0].y, events[2].y], [items[0].y, items[2].y]);
    const boxes = [...sections, ...items, ...events];
    boxes.forEach((a, i) => boxes.slice(i + 1).forEach((b) => assert.ok(clear(a, b))));
    assert.ok(boxes.every((box) => box.x + box.w <= width && box.y + box.h <= height));
    assert.deepEqual(layoutOf('timeline TD\na : x\nb').items.map((/** @type {any} */ item) => item.tone), [0, 1]);
  });

  it('says what it holds to a reader who is read it', () => {
    const svg = svgOf(INDUSTRY.replace('section None', 'section <None>'));
    assert.ok(svg.includes('<desc>17th-20th century — Industry 1.0: Machinery Steam; Industry 2.0: Electricity. 21st century — Industry 4.0: Internet. &lt;None&gt; yet</desc>'), svg);
    assert.equal(svg.includes('<title>'), false);
    const titled = svgOf(HISTORY);
    assert.ok(titled.includes('<title>History</title>') && titled.includes('; 2007</desc>'), titled);
    assert.deepEqual(['mm-section', 'mm-item', 'mm-event', 'mm-stem', 'mm-axis'].map((name) => titled.split(`class="${name}`).length - 1), [0, 4, 5, 4, 1]);
    // a title in front matter is drawn where the diagram has none of its own
    assert.ok(svgOf('---\ntitle: Above\n---\ntimeline\na').includes('<title>Above</title>'));
    assert.ok(svgOf('---\ntitle: Above\n---\ntimeline\ntitle Own\na').includes('<title>Own</title>'));
  });

  it('that holds nothing draws nothing', () => {
    for (const source of ['timeline', 'timeline TD', 'timeline\ntitle T', 'journey', 'journey\nsection S']) {
      const svg = svgOf(source);
      assert.ok(svg.includes('<svg') && !svg.includes('mm-axis') && !svg.includes('NaN') && !svg.includes('Infinity'), svg);
    }
  });
});

describe('a journey', () => {
  it('reads as Mermaid reads it', () => {
    for (const [body, expected] of /** @type {[string, any[]][]} */ ([
      ['a: 5: Me, You\nb:3\nc: -1.5: Me: You', [[null, ['a', 5, 'Me', 'You'], ['b', 3], ['c', -1.5, 'Me']]]],
      ['section S\na: 5\nsection T\nSECTION U # v\nb: x: Me', [['S', ['a', 5]], ['T'], ['U', ['b', null, 'Me']]]],
      ['a#58;b: 5: Me # c\n# d\n%% e', [[null, ['a#58;b', 5, 'Me']]]],
      ['a: : Me, , You', [[null, ['a', 0, 'Me', 'You']]]],
      ['section\nS\na: 1', [['S', ['a', 1]]]],
      ['accTitle: T\na: 5', [[null, ['a', 5]]]],
    ])) assert.deepEqual(tasks(body), expected, body);
    assert.deepEqual(['a: 1', 'title X: y # z\na: 1', 'Title X\na: 1', 'title\nX'].map((body) => astOf(`journey\n${body}`).title), [null, 'X: y', 'X', 'X']);
    assert.equal(astOf('journey title X').title, 'X');
  });

  it('refuses a line of no task', () => {
    refused('journey\n  section S\n  make tea', 3, 'make tea');
    refused('journey\nsection S: x', 2, 'section S: x');
    refused('journey\n: 5: Me', 2, ': 5: Me');
  });

  it('prints back as the tree it came from', () => {
    for (const source of [DAY, 'journey\na#58;b: 5: Me#44; too, You\n']) {
      const doc = parseMermaid(source);
      const text = toMermaid(doc);
      assert.deepEqual([parseMermaid(text).ast, toMermaid(parseMermaid(text))], [doc.ast, text], source);
    }
    const text = toMermaid(/** @type {any} */ ({ ...parseMermaid('journey'), ast: { title: 'a#b c;d', sections: [
      { name: 'x: y', tasks: [{ text: 'section x\ny', score: null, actors: ['a,b', 'c:d'] }] }] } }));
    assert.equal(text, 'journey\ntitle a#35;b c#59;d\nsection x#58; y\n#115;ection x<br>y: ?: a#44;b, c#58;d\n');
    assert.deepEqual(tasks(text.slice('journey\n'.length)), [['x#58; y', ['#115;ection x<br>y', null, 'a#44;b', 'c#58;d']]]);
  });

  it('stands each task over a face as high and as glad as its score', () => {
    const { items, faces, axis, sections } = layoutOf(DAY);
    assert.deepEqual([items.length, sections.length], [5, 2]);
    assert.deepEqual(faces.map((/** @type {any} */ face) => face.score), [5, 1, 3, 9]);
    const [five, one, three, nine] = faces.map((/** @type {any} */ face) => face.y);
    assert.ok(five < three && three < one && one < axis.y1 && nine === five);
    assert.equal(layoutOf('journey\na: -4\nb: 0').faces.map((/** @type {any} */ face) => face.y).every((/** @type {number} */ y, /** @type {number} */ i, /** @type {number[]} */ all) => y === all[0]), true);
    assert.deepEqual(items.map((/** @type {any} */ item) => [item.lines.join(' '), item.actors.join(' ')]),
      [['Make tea', 'Me'], ['Do work', 'Me, Cat'], ['Wait', ''], ['Sit down', 'Me'], ['Sleep', 'Me']]);
    const svg = svgOf(DAY);
    // glad above 3, sad below it, and neither at it
    assert.deepEqual([...svg.matchAll(/ q6,(-?\d+) /g)].map((m) => Number(m[1])), [6, -6, 0, 6]);
    assert.equal(svg.split('font-style="italic"').length - 1, 4);
    assert.ok(svg.includes('<title>My day</title>'));
    assert.ok(svg.includes('<desc>Go to work — Make tea: 5: Me; Do work: 1: Me, Cat; Wait: 3. Go home — Sit down: 9: Me; Sleep: Me</desc>'), svg);
  });
});
