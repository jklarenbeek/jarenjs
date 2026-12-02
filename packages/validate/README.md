# @jarenjs/validate

The JSON Schema validating compiler at the heart of [Jaren](https://github.com/jklarenbeek/jarenjs). It compiles JSON Schemas into optimized validation functions and fully supports `draft-06`, `draft-07`, `draft 2019-09` and `draft 2020-12` — passing the official [JSON-Schema-Test-Suite](https://github.com/json-schema-org/JSON-Schema-Test-Suite) for draft-07, 2019-09 and 2020-12, including the `$dynamicRef` scope cases.

## Usage

```javascript
import { JarenValidator } from '@jarenjs/validate';

const jaren = new JarenValidator();

const validate = jaren.compile({
  type: 'object',
  properties: {
    name: { type: 'string' },
    age: { type: 'integer', minimum: 0 }
  },
  required: ['name']
});

validate({ name: 'John', age: 30 }); // true
```

Key entry points:

- `new JarenValidator(options)` — create a validator instance
- `.addSchema(schema, key)` — register schemas for `$ref` resolution
- `.addMetaSchema(schemas, key)` — register (custom) meta-schemas, honoring `$vocabulary`
- `.addFormats(formats)` — register format validators (see [`@jarenjs/formats`](../formats))
- `.compile(schema)` — compile a schema into a validation function
- `compileAsync(validator, schema, { loadSchema })` from `@jarenjs/validate/load` — load the documents a schema's references need, then compile it — see [Loading referenced schemas](#loading-referenced-schemas)

Highlights:

- Annotation-based `unevaluatedProperties`/`unevaluatedItems`
- Spec-compliant dynamic scope for `$dynamicRef`/`$dynamicAnchor` and `$recursiveRef`/`$recursiveAnchor`
- Per-document draft handling for cross-draft references
- `$vocabulary`-aware keyword selection and per-draft `format`/content assertion defaults
- Instance-data references via the `data` keyword (json-everything data-ref) and Ajv-style `$data`
- Cross-field assertions via the `$query` extension keyword (a [Jaren JSON Query](../json/docs/QUERY-FORMAT.md) inside the schema), and a [2020-12 dialect](#checking-query-itself--the-jaren-2020-12-dialect) whose meta-schema checks it
- The JSON Schema standard output formats (`flag`, `basic`, `detailed`, `verbose`, `list`, `hierarchical`) from `@jarenjs/validate/output`, via the `outputFormat` option, and `basic`, `detailed` and `list` writing each distinct error once — see [Standard output formats](#standard-output-formats)

Schema registrations accept boolean schemas when supplied an explicit key.
Document URIs with or without an empty `#` fragment are aliases; replacing a
registration replaces both aliases. Named anchor fragments remain distinct.
A query is part of a document's URI, as written: `a.json?v=1` and `a.json?v=2`
are two documents and neither is `a.json`, so a `$ref` reaches a document only
when both spell the same query (`JK0009` otherwise), as
`@jarenjs/validate/normalize`, `@jarenjs/emit` and `deriveStrictProfile` read
one; `addSchema` keys, `getSchema`, a dialect named by `$schema` and the URI
`compileAsync` hands `loadSchema` keep it too. *Upgrade: the query was dropped
from every key, so a `$ref` with any query, or none, reached a document whose
`$id` holds another: with `{ $id: 'http://x.test/a.json?v=a' }` held, `$ref:
'http://x.test/a.json?v=zzz'` and `$ref: 'http://x.test/a.json'` answered by
it (both are `JK0009` now), and of two held documents `…?v=1` and `…?v=2` both
references answered as the first. `getSchema('http://x.test/a.json')` answered
the document held with a query (it answers `null`); an error inside such a
document was located without its query (`http://x.test/a.json#/properties/p`,
now `http://x.test/a.json?v=1#/properties/p`); a held dialect whose `$id`
holds a query was found by a `$schema` without it and not by one with it (the
reverse now, as the paragraph on `$schema` below says); and `compileAsync`
asked `loadSchema` for a referenced URI without its query, once for all its
queries (now for each as written). Spell the reference with the query of the
`$id` it names, or register the document under the URI the reference spells.*
A plain-name fragment is matched as the URI spells it, whatever characters the
name holds: `$anchor: 'a b'` is named by `#a b` (or `#a%20b`), `_a` and names
longer than 31 characters resolve as `$anchor`, `$dynamicAnchor` and a draft-07
`$id: '#name'`, and a name no anchor declares is refused `JK0009`. *Upgrade: an
anchor that was no HTML identifier of at most 31 characters (`a b`, `_a`, `1a`, a
longer name) threw an uncoded `Error` ("… already exists") where it was
declared, and in a registered document ended its registration there; a
reference to such a name named the whole document, so with no anchor of that
name `{ "$ref": "#_a" }` answered as the document.* A percent-encoding is part
of the spelling: `$anchor: 'a%20b'` is named by `#a%20b` (and `#a b`), and
`#%41` does not name `$anchor: 'A'`; `@jarenjs/validate/normalize`,
`@jarenjs/emit` and `deriveStrictProfile` match a name the same way.
An anchor spelled as a JSON Pointer (`$anchor: '/a'`, `$anchor: '%2Fa'`, or a
`$dynamicAnchor` so spelled) names nothing: `#/a` stays the pointer, so it names
the member `a` when that is a schema, and is otherwise refused `JK0009`, naming
the anchor and asking for a plain name. *Upgrade: such an anchor was what `#/a`
named, even where the pointer named another schema.* An `$id` whose fragment
is spelled so (`$id: '#/a'`, `'#%2Fa'`, `'http://x.test/r.json#/a'`) names
nothing either: the identifier is read without it, so the URI before it names
the document or the embedded resource, one that is only such a fragment names
nothing, and `#/a` stays the pointer — a reference it leads nowhere is refused
`JK0009`, naming the `$id` and asking for `$anchor` (draft-07 and earlier: an
`$id` fragment with a plain name). `@jarenjs/validate/normalize`,
`@jarenjs/emit` and `deriveStrictProfile` read it alike. *Upgrade: such an
`$id` was what `#/a` named, so `{ $id: '#/definitions/s', definitions: { s: {
type: 'string' } }, properties: { a: { $ref: '#/definitions/s' } } }` accepted
`{ a: 1 }` (the reference reached the root), held under a key alike, and a
reference to such an `$id` no place answers reached its object (it is now
refused `JK0009`); `addSchema` held a document whose `$id` is
`http://x.test/r.json#/a` under that whole URI, so `{ $ref:
'http://x.test/r.json' }` was refused `JK0009`, and one whose `$id` is only
such a fragment under the fragment (`getSchema('#/a')` answered it; without a
key it is now held under no URI, as a document without `$id`).*
The draft-04 identifier `id` is read as `$id` is only where a document declares
no draft this package knows: none, or a `$schema` naming another dialect, the
draft-04 one included. From draft-06 on `id` is no keyword: under a declared
draft-06, draft-07, 2019-09 or 2020-12 it names nothing and sets no base, so
`{ $schema: draft-07, definitions: { a: { id: '#foo', type: 'integer' } },
properties: { y: { $ref: '#foo' } } }` is refused `JK0009` ("it is named only
by id at '#/definitions/a/id', which from draft-06 on is no keyword and names
nothing; spell it $id: '#foo'"; from 2019-09 on, `$anchor: 'foo'`). *Upgrade:
`id` named its schema under every draft, so that schema accepted `{ y: 1 }`
and rejected `{ y: '1' }`, and an `id` with a path re-based the references
below it (`{ id: 'thing', properties: { z: { $ref: '#/definitions/x' } } }`
under a declared draft-07 was refused `JK0009`; it now reads the document's
`definitions/x`). Where `id` is read it now sets the base for the compile as
`$id` does: before, it did so only for registering names, so in a document
that declares no draft a `$ref` below such an `id`, or a pointer passing
through it, read the outer document's members, and a refusal below it was
located in the outer document.*
A fragment that decodes to one starting with `/` is a JSON Pointer:
`{ "$ref": "#%2F$defs%2Fx" }` names `$defs/x`, and a `%2F` separates tokens as a
`/` does wherever it sits in a pointer (`#/$defs/a%2Fb` names `b` in `a`;
`#/$defs/a~1b` names `a/b`), as `@jarenjs/validate/normalize` reads it.
*Upgrade: `#%2F$defs%2Fx` was refused `JK0009`, and `#/$defs/a%2Fb` named the
member `a/b`.* The place a pointer names is read against the nearest identifier
above it whatever its members are named: below `properties: { "a/b": { $id:
'sub/res.json', properties: { c: { $ref: 'leaf.json' } } } }`, the place
`#/properties/a~1b/properties/c` reads `leaf.json` as `sub/leaf.json`, as the member
named `ab` does. *Upgrade: a pointer through a member whose name holds `/`, `~` or a
percent-escape, or is empty, lost the base of a resource embedded below it, so that
reference answered by the `leaf.json` beside the document.* A blank `$ref` (or `$dynamicRef`) is the empty URI reference and
names the current resource, as `#` does: `{ "properties": { "p": { "$ref": "" }
}, "type": "object" }` rejects `{ "p": 1 }`. *Upgrade: a blank reference was read as
none, so that schema accepted `{ "p": 1 }`, and `{ "$ref": "" }` (a schema referring to
itself) accepted everything where it is now refused `JK0001`, as its `#` spelling is.*
A reference is read as the URL standard reads one: the C0 controls and spaces
around it are dropped, and every tab and line break inside it, so
`"#/$defs/n "` and `"#/$defs/\nn"` name `$defs/n` in the validator,
`compileNormalizer` and `@jarenjs/emit` alike. *Upgrade: the normalizer (and
the types emit derives through it) left such a reference unresolved, so
`coerceTypes` did not coerce through it and its member was typed `unknown`;
emit also named a type from the text as written, so `" #/properties/a"` named
it `PropertiesA` where `"#/properties/a"` names it `A`.*
`addMetaSchema` accepts the bundles from `@jarenjs/refs` without mutating them,
and `validateSchema` always returns a boolean. A schema with no `$schema`
uses draft-07 for both compilation and meta-schema validation.

## 🔑 JSON Schema validation keywords

Jaren supports the full set of JSON Schema validation keywords. Here's a quick overview:

- JSON data type: `type`, `nullable`, `required`
- Numbers: `maximum`, `minimum`, `multipleOf`
- Strings: `maxLength`, `minLength`, `pattern`
- Content: `contentEncoding`, `contentMediaType`
- Arrays: `maxItems`, `minItems`, `uniqueItems`, `items`, `prefixItems`, `contains`, `unevaluatedItems`
- Objects: `maxProperties`, `minProperties`, `required`, `properties`, `patternProperties`, `unevaluatedProperties`
- All types: `enum`, `const`
- Compound: `not`, `oneOf`, `anyOf`, `allOf`, `if/then/else`
- Meta: `$schema`, `$id`, `$ref`, `$anchor`, `$dynamicRef`/`$dynamicAnchor`, `$recursiveRef`/`$recursiveAnchor`, `$vocabulary`
- **Non-standard**: `data` (json-everything's [data-ref](https://docs.json-everything.net/schema/examples/data-ref/) proposal), Ajv-style `$data` references, and the [`$query` keyword](#query--cross-field-assertions) below

A `pattern`, a `patternProperties` key and a string checked by the `regex`
format are ECMA-262 pattern sources, as JSON Schema 2020-12 Validation §6.3.3
reads them, compiled in Unicode mode: `"/a/"` matches only text that contains
`/a/`, and `"/a/i"` only text that contains `/a/i`. A failure's
`params.pattern` is the string the schema wrote. A RegExp that JavaScript code
places in a schema keeps its own flags. A string that is no valid Unicode-mode
source but compiles as a `v`-mode literal (`"/[\\p{L}--[a-z]]/v"`) is still
read as that literal: a JSON document has no other way to write a `v`-mode
pattern (a `patternProperties` key is always a string), so the literal stays the
spelling for one; one that compiles neither way is refused `JK0014` when
the schema compiles (it was an uncoded `SyntaxError`). *Upgrade: a string written
`/source/flags` used to be read as a regular-expression literal, so `"/a/"`
accepted `"a"` and `"/a/i"` accepted `"A"`; drop the slashes and spell a
flag inside the source (`"[Aa]"` for case-insensitivity). `params.pattern`
used to carry the compiled source, with every `/` escaped as `\/`.*

The same reading is exported as `createSchemaPatternTester(pattern)` from
`@jarenjs/validate/references` (which loads no validator) and
`@jarenjs/validate/normalize`: it
returns a repeatable `(text) => boolean` predicate (`undefined` for no
pattern) and throws a `SyntaxError` for a string that compiles neither way.
`@jarenjs/forms` compiles a field's `pattern` through it, so a form field and
the validator accept the same strings.

<details>
<summary>🔥 For a complete list of supported keywords and their implementation status, click here</summary>

### 🔑 JSON data type

- type | _`NaN`, an Array subclass instance, `{ constructor: Array }` and the other values listed under [Values JSON cannot carry](#values-json-cannot-carry) are each read one way whatever stands beside `type`_
- nullable | _(OpenAPI)_
- required | _as boolean: rejects `undefined` when this schema is invoked; object member presence is declared with the parent's `required` array_

### 🔑 Keywords for numbers

- maximum / minimum<br />and exclusiveMaximum / exclusiveMinimum
- multipleOf

A numeric `exclusiveMinimum`/`exclusiveMaximum` is its own bound and applies beside `minimum`/`maximum`: `{ "minimum": 5, "exclusiveMinimum": 3 }` rejects `4`, `{ "maximum": 5, "exclusiveMaximum": 10 }` rejects `6`, and the same holds for `bigint` values and for `formatMinimum`/`formatExclusiveMinimum` and `formatMaximum`/`formatExclusiveMaximum`. The draft-04 boolean spelling still modifies the inclusive bound: `true` makes it exclusive and `false` leaves it inclusive. *Upgrade: the exclusive bound used to replace the inclusive one, so `4` and `6` above passed, and `{ "minimum": 5, "exclusiveMinimum": false }` accepted `1` while `{ "maximum": 5, "exclusiveMaximum": false }` rejected `5`.*

`multipleOf` is decided on the decimals the step and the value spell — the shortest decimal that reads back as each, the digits `String(x)` prints — so a value is a multiple exactly when the quotient of those decimals is a whole number, at every magnitude: `{ "multipleOf": 0.1 }` accepts `0.3` and refuses `0.30000000000000004`, `{ "multipleOf": 10000000 }` refuses `20000001`, and `1e308` is a multiple of `0.5` and none of `3`. A step a `$data` reference reads is read alike. *Upgrade: the float quotient used to be compared with its rounding at a fixed tolerance of `1e-6`, so a large step took values far from any multiple (`{ "multipleOf": 10000000 }` accepted `5`, `9` and `20000001`), a decimal step took the float neighbours of a multiple (`0.30000000000000004` for `0.1`), and a multiple whose float quotient drifted past the tolerance was refused (`0.5` for `1e-15`).*

BigInt instance values are supported too: `maximum`/`minimum`/`exclusiveMaximum`/`exclusiveMinimum` and `multipleOf` compile dedicated BigInt comparators when the data is a `bigint`.

### 🔑 Keywords for strings

- maxLength / minLength
- pattern

### 🔑 Keywords for content

- contentEncoding | asserts in `draft7`, annotation-only from `draft2019` on (spec default), controlled by the `contentValidation` option
- contentMediaType | same assertion defaults; `application/json` content is parse-checked, decoded first under `contentEncoding: 'base64'`; under an encoding the validator does not decode (`base32`, `BASE64`) it is not checked, as `contentEncoding` alone does not check it. *Upgrade: the check decoded the string as base64 whatever `contentEncoding` named, so `{ "contentEncoding": "base32", "contentMediaType": "application/json" }` rejected the base32 JSON document `'PMRGC5BCHI2H2==='`; collected errors lose those `contentMediaType` failures.*
- ❌ contentSchema | annotation only (never asserted)

Base64 JSON content validation decodes UTF-8 in both browser and Node runtimes;
it does not require Node's `Buffer` global.

### 🔑 Keywords for format

- format | _a format judges the values of its own type and takes every other value: a string format a string, a number format of [`@jarenjs/formats`](../formats) (`int8` … `uint64`, `float16`, `float32`, `float64`, `float`, `double`) a number. An integer format also judges a `bigint`, by its own range and exactly (`int64` takes `2n ** 63n - 1n` and refuses `2n ** 63n`); a floating point format takes a `bigint`. *Upgrade: a number format read every value as the number `Number()` converts it to, so `{ "format": "int32" }` refused `'abc'`, `{}` and `[1, 2]`, which it takes now as a string format takes a number (`''`, `true` and `'12'` were taken, and are); and a `bigint` was judged as the number it converts to, so `int64` refused `2n ** 63n - 1n`, which it takes now. A number out of range, or one that is no integer under an integer format, is refused as before.*_
- formatMinimum / formatMaximum<br />or formatExclusiveMinimum / formatExclusiveMaximum

### 🔑 Keywords for array

- maxItems / minItems
- uniqueItems | _two items repeat when they are equal by the relation `const` and `enum` compare by, whichever comes first: see [Values JSON cannot carry](#values-json-cannot-carry)_
- items
  - items | as schema or tuple _deprecated in `draft2020`_
  - items | as schema only _new `draft2020`_
- prefixItems | as tuple _new `draft2020`_
- additionalItems | as schema _deprecated in `draft2020`_
- contains
- maxContains / minContains | _new `draft2019`_
- unevaluatedItems | _new `draft2019`_

An empty `items` array is a tuple of no positions: every element lies past it,
so `additionalItems` beside it applies to every element (`{ "items": [],
"additionalItems": false }` admits only the empty array), as it applies past
the last position of a longer tuple; alone it constrains no element. *Upgrade:
`additionalItems` beside an empty `items` array was ignored, so that schema
accepted every array.*

An array element is never absent: an array holds a value at each index below
its length, and `JSON.stringify([undefined])` sends `[null]`. So an element
holding `undefined`, or a hole, is read as the non-JSON value it is, in both
modes and whatever schema reaches it: no `type` names it, no `enum` or `const`
holds it, `allOf`, `anyOf`, `oneOf` and `not` test their subschemas against
it, and a `$query` fails it with `JQ2011`, since the query has no document
there to read. `{ "items": { "type": "boolean" } }` refuses `[undefined]` as
it refuses the `[null]` JSON sends there; an absent member and an absent root
still pass `type`. *Upgrade: only a lone `type` item schema refused such an element, and
only when validation stopped at the first failure; collecting errors, with
another keyword beside `type`, or through `$ref`, `allOf`, `anyOf`, `enum`,
`not` or `unevaluatedItems`, it passed, and `contains` counted it as a match.*

### 🔑 Keywords for object

- maxProperties / minProperties
- required | _as array! An own non-enumerable member is present and an inherited one absent, whatever stands beside `required`: see [Values JSON cannot carry](#values-json-cannot-carry)_
- properties
- patternProperties
- additionalProperties
- dependencies | _deprecated in `draft2019`_
- dependentRequired | _new `draft2019`_
- dependentSchemas | _new `draft2019`_
- propertyNames
- unevaluatedProperties | _new `draft2019`_
- [propertyDependencies](https://github.com/json-schema-org/json-schema-spec/blob/main/specs/proposals/propertyDependencies.md) | _proposal, off unless the `propertyDependencies` option is set — see [below](#propertydependencies--select-a-subschema-by-a-members-value)_

### 🔑 Keywords for all types

- enum
- const

`const`, `enum`, their `$data` and `data` forms, `uniqueItems: true` and the
`$data` form of `uniqueItems` answer by one relation, `equalsDeep` of
[`@jarenjs/core`](../core): an instance other than `undefined` is the
constant, or is listed, exactly when the relation takes the two as equal, and
two items repeat exactly when it does, in either order of the two and in both
modes. (An instance that is `undefined` is outside that sentence: the keywords
for array, above, say how an element holding it is read.) On JSON values it is the
equality the specification describes: numbers by value, objects by their
members whatever their order, arrays by position. What it answers for a value
no JSON text holds (a symbol, a function, a wrapper object, a `Date`, a `Map`)
is in the table under [Values JSON cannot carry](#values-json-cannot-carry).
An instance that holds itself is compared as the value it unfolds to, however
many members lead back into the cycle. *Upgrade: `const`, `enum` and
`uniqueItems` did not return for an instance holding a cycle that two of its
members lead back into (`a.x = a; a.y = a`, a tree whose nodes hold their
parent).*

### 🔑 Compound keywords

- not
- oneOf
- anyOf
- allOf
- if / then / else

See also:
- [Schema Composition](https://json-schema.org/understanding-json-schema/reference/combining)
- [Applying Subschemas Conditionally](https://json-schema.org/understanding-json-schema/reference/conditionals)

### 🔑 Meta keywords

- $schema | used for draft detection, vocabulary selection and cross-draft references
- $id
- $ref
- $anchor
- $recursiveRef | _new `draft2019` &amp; deprecated in `draft2020`_
- $recursiveAnchor | _new `draft2019` &amp; deprecated in `draft2020`_
- $dynamicRef | _new `draft2020`_
- $dynamicAnchor | _new `draft2020`_
- $data | _(Ajv specific)_
- [$vocabulary](https://github.com/json-schema-org/json-schema-spec/blob/main/proposals/vocabularies.md) | _new `draft2019`_ - a custom metaschema that omits the validation vocabulary turns keywords like `type` and `minimum` into annotations; a metaschema that declares the `format-assertion` vocabulary turns format assertion on; one that requires a vocabulary this package does not implement is refused (`JK0016`); a metaschema whose own `$schema` names an earlier draft declares nothing by it

### 🔑 Non-standard keywords

- `data` | json-everything's [data-ref](https://docs.json-everything.net/schema/examples/data-ref/) proposal

  The `data` keyword allows you to reference values from the instance being validated, enabling dynamic constraints based on other parts of the data.

  **Example - Requiring B >= A:**
  ```json
  {
    "type": "object",
    "properties": {
      "A": { "type": "number" },
      "B": {
        "type": "number",
        "data": {
          "minimum": "/A"
        }
      }
    }
  }
  ```
  - Passes: `{ "A": 5, "B": 10 }` (10 >= 5)
  - Fails: `{ "A": 15, "B": 10 }` (10 < 15)

  **Example - Enum from instance array:**
  ```json
  {
    "type": "object",
    "properties": {
      "color": {
        "data": {
          "enum": "/validColors"
        }
      },
      "validColors": {
        "type": "array",
        "items": { "type": "string" }
      }
    }
  }
  ```

  **Supported keywords within `data`:**
  - Number constraints: `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`
  - String constraints: `minLength`, `maxLength`, `pattern`, `format`
  - Array constraints: `minItems`, `maxItems`
  - Object constraints: `minProperties`, `maxProperties`
  - Value constraints: `enum`, `const`

  Both absolute JSON Pointers (e.g., `/A`, `/limits/min`) and relative JSON Pointers (e.g., `0/parent`, `1/sibling`) are supported. A reference that cannot be compiled (`{ "minimum": "abc" }`) fails the compile, as it does for `$data`; a reference that compiles but finds no value in the instance asserts nothing, and so does one that finds a value the keyword does not assert by: anything but a number for a bound (`NaN` included), anything but a number above 0 for `multipleOf`, anything but a non-negative integer for a count (`minLength`, `maxItems`, ...), anything but a string that is a regular expression for `pattern`, anything but a string for `format`, anything but an array for `enum` (`const` takes every value). *Upgrade: a bound or a count that found `NaN` refused every instance, a count that found `1.5`, `-1` or `Infinity` and a `multipleOf` that found `0` or a negative number asserted by them (a `multipleOf` of `0` refused every number), and a `pattern` that found `'('` threw an uncoded `SyntaxError` while validating.*

- `$data` | Ajv-style instance references (`{ "minimum": { "$data": "1/limit" } }`) — supports every keyword the `data` list above supports, plus `uniqueItems` and `required`. Takes the same three reference forms: empty for the whole instance, an absolute JSON Pointer (`/limit`), or a Relative JSON Pointer (`1/limit`). Refs compile once at schema compile time through the compiled pointer engine of `@jarenjs/json`, and a reference that cannot be compiled **fails the compile** rather than quietly resolving to nothing — a constraint that disables itself is worse than a rejected schema. Only a string `$data` is a reference: an object whose `$data` is anything else is a plain value, so `{ "const": { "$data": 5 } }` admits only `{ "$data": 5 }`. *Upgrade: such a `const` accepted every value, and `{ "const": { "$data": "" } }` (the whole instance) refused every value.*

- `$query` | Jaren's cross-field assertion keyword — see [below](#query--cross-field-assertions)

### 🔑 Miscellaneous keywords

- ❌ strict
- ❌ strictFormat
- ❌ strictTuple
- errorMessage | author-supplied messages that override text (never structure) — see [Error messages &amp; i18n](#error-messages--i18n)
- definitions | used by initial schema traversal _deprecated in `draft2019`_
- $defs | used by initial schema traversal _new `draft2019`_
- components | _(OpenAPI)_

</details>

## 🛠️ Notable capabilities

### 👉 Modelling Inheritance with JSON Schema

Jaren fully supports `unevaluatedProperties`, so the inheritance patterns from the [Modelling Inheritance](https://json-schema.org/blog/posts/modelling-inheritance) blog post work out of the box. Annotations flow from `properties`, `patternProperties`, `additionalProperties` and every in-place applicator (`allOf`/`anyOf`/`oneOf`/`if-then-else`/`$ref`/`dependentSchemas`/`propertyDependencies`), with annotations from failed branches correctly discarded.

See also:
- [json-schema-core](https://json-schema.org/draft/2020-12/json-schema-core#name-unevaluatedproperties)
- [Combining unevaluatedProperties and ref: # #375](https://github.com/orgs/json-schema-org/discussions/375)

### 👉 Express array constraints more cleanly

Jaren fully supports `unevaluatedItems`, covering the array patterns from the 2020-12 [release notes](https://json-schema.org/draft/2020-12/release-notes#contains-and-unevaluateditems): items evaluated by `items`, `prefixItems`, `additionalItems` and (in 2020-12) `contains` are tracked, and everything left over is validated by the `unevaluatedItems` schema.

### 👉 Using Dynamic References to Support Generic Types

Jaren fully supports `$dynamicRef`/`$dynamicAnchor` (2020-12) and `$recursiveRef`/`$recursiveAnchor` (2019-09), including the generic-type patterns from the [dynamicRef and generics](https://json-schema.org/blog/posts/dynamicref-and-generics) blog post. Resolution follows the specification's dynamic-scope rules: entering a schema resource brings all of its dynamic anchors into scope, and a `$dynamicRef` resolves to the anchor in the outermost resource of the dynamic scope.

See also:
- [Understanding lexical dynamic scopes](https://json-schema.org/blog/posts/understanding-lexical-dynamic-scopes)
- [$dynamicRef and $dynamicAnchor](https://json-schema.org/draft/2020-12/release-notes#dollardynamicref-and-dollardynamicanchor)

### 👉 Runtime schema manipulation of constraints

Jaren supports the `data-ref` proposal from json-everything through the `data` keyword, plus Ajv-style `$data` references. Both allow a schema constraint to take its value from the instance being validated:

- Absolute JSON Pointers (e.g., `/A`, `/limits/min`)
- Relative JSON Pointers (e.g., `0/parent`, `1/sibling`); `relativePointerDialect: 'bhutton-00'` also takes index manipulation (`0+1`, `1-1/name`), see [below](#relative-pointer-dialect)
- All common constraint keywords: `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`, `minLength`, `maxLength`, `pattern`, `format`, `enum`, `const`, `minItems`, `maxItems`, `minProperties`, `maxProperties`

The refs compile once at schema compile time through the compiled pointer engine of [`@jarenjs/json`](../json) and resolve allocation-free per validation.

Dynamic `const` and `enum` compare by the same equality as their static forms,
and a dynamic `uniqueItems` that finds `true` makes the check `uniqueItems: true`
makes: one relation decides all of them (the keywords for all types, above).
A dynamic `uniqueItems` that finds `false` or a value that is no boolean, and a
dynamic `required` that finds no array or one holding anything but member names,
assert nothing, as every reference keyword does on a value it does not assert
by. *Upgrade: a dynamic `uniqueItems` that found a value that is no boolean
(`'yes'`, `1`, `{}`, `[]`) refused an array with a repeated item, and a dynamic
`required` that found `['a', 1]` required `a` and `1`.*
Dynamic string bounds count in the compiler's `lengthUnit` (or `useGrapheme`) as well.

#### Relative pointer dialect

A Relative JSON Pointer has two revisions. The validator speaks
draft-handrews-relative-json-pointer-01 by default, the one JSON Schema 2020-12
references and the official `relative-json-pointer` format suite asserts: a
level count, then `#` or a JSON Pointer. `relativePointerDialect: 'bhutton-00'`
selects draft-bhutton-relative-json-pointer-00, which adds an index
manipulation, a `+` or `-` and a non-negative integer after the level count,
that steps along the array the location is an item of. The one option decides
the `data` keyword, `$data` and the `relative-json-pointer` format together:

```javascript
const jaren = new JarenValidator({ relativePointerDialect: 'bhutton-00' });

// Each item may not exceed the item after it; the last item has none.
const ascending = jaren.compile({
  type: 'array',
  items: { type: 'number', maximum: { $data: '0+1' } },
});
ascending([1, 2, 3]); // true
ascending([1, 3, 2]); // false

const pointer = jaren.addFormats(jsonFormats).compile({ format: 'relative-json-pointer' }); // formatAssertion on
pointer('1-1/name'); // true under 'bhutton-00', false by default
pointer('+1/foo/bar'); // false under both
```

A reference the default grammar refuses (`0+1`) is a compile-time error, as
every malformed reference is; a shifted reference that reaches no array item (the
last item's `0+1`) finds no value and asserts nothing. Any value other than
`'handrews-01'` or `'bhutton-00'` throws a `TypeError` when a schema compiles,
so a misspelling cannot leave the default grammar in force unnoticed.

A meta-schema that asserts the `relative-json-pointer` format (the `$data`
reference meta-schema `@jarenjs/refs` keeps in `src/data.json` does) is checked
in the grammar of the validator that compiles it, so a `$data` of `0+1` passes
that meta-schema under `'bhutton-00'` and fails it by default; a validator that
checks schemas for another application must be given the same option.

See also:
- [$data](https://github.com/json-schema-org/json-schema-spec/issues/51)
- [Ajv $data spec](https://github.com/ajv-validator/ajv/tree/master/spec/extras/%24data)
- [data-ref](https://docs.json-everything.net/schema/examples/data-ref/)

### 👉 Vocabularies and cross-draft references

A schema's `$schema` declaration is honored per document: referenced documents that declare a different draft are processed with that draft's keyword set (a draft-07 document ignores `dependentRequired`, `dependentSchemas`, `minContains`, `maxContains`, `unevaluatedProperties` and `unevaluatedItems`; a 2019-09 or draft-07 document ignores `prefixItems`, so its `items: false` forbids every item; a draft-07 or 2020-12 document ignores `$recursiveRef`, a draft-07 or 2019-09 one `$dynamicRef`, while one whose `$schema` names no known draft reads both). A document that declares no `$schema` reads every keyword. A `$ref` target is processed with the draft its own place declares — the nearest `$schema` on the way to it in the document that holds it, the referencing one or another — however it is compiled (`compile`, `addSchema` + `compile`, `compileAsync`) — at the end of a chain of bare `$ref`s too, whose own references resolve against its own base, and below a keyword no draft defines (the `components` of an OpenAPI document), where the nearest `$schema` on the way is its document's or one an object on the way declares. *Upgrade: the end of a chain of two or more bare `$ref`s from a compiled `$ref` was read under no draft, and its own references against the base of the chain's first hop: with `urn:doc` holding `$defs: { o: { $ref: '#/$defs/r/$defs/s' }, r: { $schema: draft-07, $defs: { s: { prefixItems: [{ type: 'string' }] } } } }`, `{ $ref: 'urn:doc#/$defs/o' }` refused `[1]`, which a `$ref` straight to `s` accepts (both accept it now); and a target below such a keyword was read under no draft, so a draft-07 document's `#/components/schemas/p` applied `prefixItems`, and the siblings of its `$ref`.* *Upgrade: a reference target was compiled with no declared draft, so `{ "$schema": "https://json-schema.org/draft/2019-09/schema", "$defs": { "t": { "prefixItems": [{ "type": "integer" }] } }, "$ref": "#/$defs/t" }` rejected `["5"]`, which the same `prefixItems` written inline accepts; the other declared-draft gates (`dependentRequired`, `dependentSchemas`, `minContains`, `maxContains`, `unevaluatedProperties`, `unevaluatedItems`, `propertyDependencies`) read a target the same way, so collected errors lose the failures of keywords the target's draft does not have. The keywords beside a target's own `$ref` assert by its document's draft too: a draft-07 target `{ "$ref": "#/definitions/y", "minimum": 5 }` referenced from a 2020-12 schema no longer asserts `minimum`, and a 2020-12 one referenced from a draft-07 schema now does; and a 2020-12 document referenced from a draft-07 schema, or from one that declares no draft, now counts the items its `contains` matches as evaluated for its `unevaluatedItems`.* Custom metaschemas with `$vocabulary` are respected — omitting the validation vocabulary turns validation keywords into annotations (`type` and `required` inside `items`, `minContains`/`maxContains` beside `contains`, and `maxItems`, which then no longer bounds the items `items` and `contains` look at), and declaring the format-assertion vocabulary turns format assertion on. A meta-schema whose `$vocabulary` requires (`true`) a vocabulary this package does not implement — any but those of 2019-09, 2020-12 and draft-next (the hyper-schema one's keywords are annotations, as they are read) and the Jaren query vocabulary — refuses a schema of its dialect `JK0016`, naming the meta-schema and the vocabulary, where a place under that dialect compiles (in a held document a `$ref` reaches, by the first call that reaches it, as any refusal of a held document): read on, that vocabulary's keywords would be annotations and assert nothing, where 2019-09 and 2020-12 ask a validator to refuse the schema. Declared `false`, or in a meta-schema of a draft without `$vocabulary`, it is read as before. *Upgrade: such a schema compiled, and the unknown vocabulary's keywords asserted nothing.* A meta-schema's `$vocabulary` is read only where it is a keyword of the meta-schema itself: from 2019-09 on, or under no `$schema` of its own, where every keyword is read; under a `$schema` naming draft-07, draft-06 or draft-04, or a dialect read as draft-07, the member declares nothing and switches no vocabulary off. *Upgrade: a draft-07 meta-schema declaring `$vocabulary: { "https://json-schema.org/draft/2020-12/vocab/core": true }` turned validation off, so `type: 'string'` under its dialect accepted `1`; it refuses it now, and so do the readers handed the dialect.* Each place reads the vocabularies of the dialect governing it — the nearest `$schema` on the way to it in its own document, an embedded resource's own included — and so do the assertions a draft defaults (`format` before 2020-12, `contentEncoding`/`contentMediaType` before 2019-09), so a held document answers alike compiled directly and through a `$ref`; a place under no `$schema` reads the compile's, and the `formatAssertion` and `contentValidation` options decide everywhere. A `$ref` target below a keyword no draft defines reads them as it reads its draft, by the nearest `$schema` on the way to it (its document's, or one an object on the way declares), so it answers as the same subschema under `$defs` of that document does, and where that dialect requires a vocabulary this package does not implement it is refused `JK0016` as that subschema is, by the first call that reaches it, naming its place (`urn:doc#/components/schemas/p`, or its own `$schema` where it declares the dialect itself). *Upgrade: under a held dialect that requires such a vocabulary, with `urn:doc` holding `{ $schema: dialect, components: { schemas: { p: { type: 'string' } } }, $defs: { q: { type: 'string' } } }`, `{ $ref: 'urn:doc#/components/schemas/p' }` compiled and answered under the compile's vocabularies, where `{ $ref: 'urn:doc#/$defs/q' }` was refused `JK0016`; both are refused now. Declare the vocabulary `false` in the meta-schema, or give the target a `$schema` this package implements.* *Upgrade: a target below such a keyword read the compile's vocabularies. Under a held dialect without the validation vocabulary, with `urn:doc` holding `{ $schema: dialect, components: { schemas: { p: { type: 'string' } } } }`, `{ $ref: 'urn:doc#/components/schemas/p' }` refused `1`, which a `$defs` member of the same document accepts (both accept it now); a 2020-12 document's `#/components/schemas/p` asserted nothing under a root of that dialect (now asserts), and a draft-07 document's `contentMediaType` there accepted `'{'` under a 2020-12 root (now refused).* *Upgrade: every place read the vocabularies and those defaults of the compile's root. Under a held dialect without the validation vocabulary, `{ $ref: key }` to a document declaring it, `{ type: 'object', properties: { b: { type: 'integer' } }, required: ['b'] }`, refused `{ b: 'n' }` and `{}`, which compiling the document accepts (both now accepted), and a 2020-12 document referenced from a root under that dialect asserted nothing; a held draft-07 document's `format: 'email'` accepted `'x'` through a `$ref` from a 2020-12 root (now refused, as compiling it alone does), a 2020-12 one's refused `'x'` through a `$ref` from a draft-07 root (now accepted), and a draft-07 document's `contentMediaType` asserted nothing under a 2020-12 root (now asserts).* *Upgrade: under a metaschema without the validation vocabulary, `{ "items": { "type": "string" } }` used to reject `[5]`, `minContains`/`maxContains` counted, and `{ "maxItems": 1, "items": { "properties": { "x": false } } }` accepted `[{}, { "x": 1 }]` because it stopped at the first item; a 2019-09 or draft-07 document with `prefixItems` beside `items: false` accepted any array, and a draft-07 document asserted `minContains`, `maxContains`, `unevaluatedProperties` and `unevaluatedItems`.*

**How a `$schema` is read.** A `$schema` names a draft by its exact URI: every
meta-schema json-schema.org publishes for draft-06, draft-07, 2019-09, 2020-12
and draft-next (read as 2020-12) — the dialect, its vocabulary meta-schemas,
its hyper-schema, link and output schemas — and the Jaren 2020-12 dialect,
with `http:` and `https:`, the host in any case (`HTTPS://JSON-SCHEMA.org/…`;
RFC 3986 makes scheme and host case-insensitive, never the path), and a
trailing empty fragment (`#`), read alike. A dialect the validator holds is
looked up by its `$schema` as a `$ref` to the same URI resolves — the scheme
and host in any case, a default port and dot segments dropped
(`https://example.com:443/a/../a/d` names `https://example.com/a/d`), the query and
every percent-encoding as written, and failing that by the URI as written —
as every schema it holds is registered and referenced (`addSchema` keys, `$id`, `$ref`,
`getSchema`, `validateSchema` and `compileAsync` alike, in every scheme).
*Upgrade: a held dialect named with an upper-case scheme or host
(`HTTPS://EXAMPLE.com/my-dialect` for `https://example.com/my-dialect`) was
read as draft-07, its `$vocabulary` was not read, `validateSchema` answered
`false` for want of the meta-schema, and `compileAsync` asked `loadSchema`
for it as spelled; now it is read by the held meta-schema and the loader is
asked for `https://example.com/my-dialect`. A schema registered again under
a key in another case replaces the first, as under the same key; and outside
the web schemes (`app://Example.COM/x`) an `$id` and a `$ref` that differ only
in the host's case now name one schema (one was refused `JK0009`).* *Upgrade: the hyper-schema, link and
output schemas (`https://json-schema.org/draft/2020-12/hyper-schema`,
`http://json-schema.org/draft-06/links#`) and an upper-case scheme or host
were read as an unknown dialect, draft-07: under
`https://json-schema.org/draft/2020-12/hyper-schema`, `prefixItems` and
`dependentRequired` asserted nothing, and now assert; `compileAsync` asked the
host's `loadSchema` for an upper-case json-schema.org URI, and no longer
does.* Any
other URI names the draft of the meta-schema it identifies when the validator
holds one (`addMetaSchema`, `addSchema`, a schema passed beside it to
`compile`, or one `compileAsync` loads): that meta-schema's own `$schema` is
read the same way, so a dialect that extends 2020-12 under a URI of its own is
read as 2020-12, whether it was registered before or after the schemas that
declare it. One reading is made when a schema is walked: in a schema
registered before the validator holds the meta-schema its `$schema` names, or
compiled with that meta-schema passed beside it, a `$ref` beside an `$id`
resolves as draft-07 resolves it, against the enclosing base, and a compile
that then finds nothing there is refused `JK0008` naming that URI — register
the dialect first. A `$schema` that names
no draft either way — an unregistered
dialect, or meta-schemas that lead to none or back to themselves — is read as
draft-07. `detectSchemaDraft` without its `held` argument holds no
meta-schemas, so it reads a `$schema` by its URI only, and a custom dialect as
draft-07; so do `compileNormalizer`, `indexSchemaResources`,
`deriveStrictProfile` and `@jarenjs/emit` unless they are handed the validator
as `dialects` (`compileNormalizer(schema, { useDefaults: true, dialects:
validator })`): then each `$schema` is read through the meta-schemas that
validator holds, as its compile reads it — under a held
`https://example.com/my-dialect` that extends 2020-12, `{ $schema:
'https://example.com/my-dialect', $defs: { s: { type: 'object' } }, $ref:
'#/$defs/s', properties: { a: { default: 1 } } }` fills `{ a: 1 }` (`{}` by
name alone). They read each place's vocabularies as the validator does: where
the dialect governing a place leaves the validation vocabulary out of its
`$vocabulary`, they type, require, profile and coerce by none of that place's
validation keywords (`type`, `required`, `enum`, ...: the document they read
is `withoutUnreadVocabularies(schema, { dialects })`), and a dialect requiring
a vocabulary this package does not implement refuses them `JK0016`, as it
refuses the validator. *Upgrade: `dialects` is new; without it nothing
changes.* *Upgrade: they read the draft only, so under a held dialect without
the validation vocabulary `{ type: 'object', properties: { b: { type:
'integer' } }, required: ['b'] }`, which the validator accepts as `{ b: 'n' }`
and as `{}`, was emitted as a required `b: number`, profiled as a required `{
b: { type: 'integer' } }` and normalized with `coerceTypes` from `{ b: '5' }`
to `{ b: 5 }`; it is now emitted with `b?: unknown`, profiled as any value and
left `{ b: '5' }`.* A `$vocabulary` turns the
validation and format-assertion vocabularies on by their exact URIs only,
declared `true` or `false` alike (`false` only lets a validator that does not
implement a vocabulary go on without it). *Upgrade: the draft came from a
substring of the `$schema` URI, so an unregistered
`https://example.com/2020-12/my-dialect` was read as 2020-12 (now draft-07),
`https://json-schema.org/draft/06/schema` as draft-06 (now draft-07), a URI
spelling `draft-07` or `draft/07` (`https://json-schema.org/draft/07/schema`)
as a known draft-07 whose `$recursiveRef` and `$dynamicRef` apply nothing
(now an unknown dialect, which reads both), and a registered dialect `https://example.com/my-dialect` that extends 2020-12 as
draft-07: `{ "$schema": "https://example.com/my-dialect", "prefixItems": [{
"type": "string" }] }` accepted `[1]`, and now refuses it. A meta-schema whose
`$vocabulary` declares `https://example.com/vocab/validation-extras` (or
`https://example.com/vocab/format-assertion-lite`) but not the validation (or
format-assertion) vocabulary asserted `type` (`format`); both are now
annotations there (declared `false`; required, that vocabulary refuses the
schema `JK0016`).*

Modern reference chains preserve supported sibling assertions, including
dependent schemas and dynamic references. Draft-07 retains its reference-only
behavior, ignoring siblings beside `$ref`: an `$id` beside a draft-07 `$ref`
names the object but does not set the base the reference resolves against
(the schema being compiled reads `$ref` and the `$id` beside it as draft-07
does when it declares no `$schema`). `compile`,
`addSchema` and `compileAsync` read it alike, and a reference that then
resolves to nothing the validator holds is refused when it compiles
(`JK0008`, naming the URI and the repairs). A document registered with
`addSchema` (or loaded) that declares no `$schema` is read by each compile
under the draft that compile names, whichever reference reaches the object —
its `$id` or a pointer (`#/$defs/a`): a draft-07 (or undeclared) compile
resolves the `$ref` beside the `$id` against the enclosing base, a 2019-09 or
2020-12 compile against the `$id`. A draft-07 compile resolves such a `$ref`
when a call first reaches it: with nothing held at the URI draft-07 reads, that
call is refused `JK0008` naming it (an instance that does not reach it
answers), and the URI the `$id` names is not needed; `compileAsync` loads the
URI the compile reads, and one its loader cannot serve is refused by that call
too, as `compile` refuses it. *Upgrade: a call that reached such a
reference threw an uncoded `Error` ("…, is not found in init-cache").* *Upgrade: a
draft-07 compile read such an object two ways — a reference to its `$id`
against the enclosing base, a pointer to it against the `$id` — so with both
URIs held the two references answered differently; a pointer now reads what the
`$id` reference reads (with only the URI the `$id` names held it answered, and
it is now refused `JK0008` on the call that reaches it). With only the URI
draft-07 reads held the compilation was refused `JK0009` naming the other, and
it now answers; a loop only the `$id` reading makes (`sub/name.json` holding `{ "$ref":
"…/root.json#/$defs/a" }`) refused a draft-07 compile `JK0001`, and it now answers;
`compileAsync` asked the loader for the URI the `$id` names (`sub/name.json`), and now
asks for the one draft-07 reads (`name.json`).* *Upgrade: the walk that registers a schema resolved such a
`$ref` against the `$id`, so `compileAsync` loaded `sub/name.json` for
`{ "$defs": { "a": { "$id": "sub/a.json", "$ref": "name.json" } }, "$ref":
"sub/a.json" }` and the validator then threw an uncoded `Error` on its first
call, and a pointer to that object (`#/$defs/a`) read `sub/name.json` where
draft-07 reads `name.json` — with only `sub/name.json` held it answered, and
it is now refused `JK0008`.*

## `propertyDependencies` — select a subschema by a member's value

`propertyDependencies` is the
[proposal](https://github.com/json-schema-org/json-schema-spec/blob/main/specs/proposals/propertyDependencies.md)
that replaces the `oneOf`/`if`-`then` ladder for the commonest dispatch: pick the
schema an object must satisfy from the string held by one of its members. It is
not part of 2020-12, so it is **off by default** — an unknown keyword, exactly
as before — and asserts only when the `propertyDependencies` option is set.
While it is off the keyword is not looked into at all: a `$ref`, `$id`, `$anchor`
or `$dynamicAnchor` inside it registers nothing, so a schema written for a
validator that supports it compiles here exactly as it did before.

With the option on it applies to documents of draft 2020-12, to documents that
declare the proposal's own dialect (`https://json-schema.org/draft/next/schema`,
read as 2020-12) and to documents that declare no draft. A document that declares
draft 2019-09 or older, or any `$schema` this package does not recognise (read as
draft-07), keeps ignoring the keyword and does not look into it either; the
`draftVersion` option does not matter, only the declared `$schema`.
*Upgrade: a document that declares `https://json-schema.org/draft/next/schema`
was read as draft-07 for every keyword; it is now read as 2020-12, the draft
next descends from.*

```javascript
const jaren = new JarenValidator({ propertyDependencies: true, collectErrors: true });

const validate = jaren.compile({
  type: 'object',
  required: ['kind'],
  properties: { kind: { type: 'string' } },
  propertyDependencies: {
    kind: {
      circle: { required: ['radius'], properties: { radius: { type: 'number' } } },
      square: { required: ['side'], properties: { side: { type: 'number' } } }
    }
  },
  unevaluatedProperties: false
});

validate({ kind: 'circle', radius: 2 }).valid;   // true
validate({ kind: 'circle', side: 2 }).valid;     // false: required 'radius' is missing
validate({ kind: 'square', side: 2 }).valid;     // true
validate({ kind: 'triangle' }).valid;            // true: no subschema is listed for it
```

When the instance is an object, the outer key is a member of it, that member
holds a **string** and the inner key is equal to that string, the **whole
instance** must validate against the subschema stored there — the keyword reads
as `{ if: { properties: { kind: { const: 'circle' } }, required: ['kind'] }, then: … }`
without evaluating the `if`. A member that is absent or holds any other type
selects nothing, and the lookup is by exact own name, so a value such as
`"toString"` never reaches `Object.prototype`.

It is an in-place applicator like `dependentSchemas`: the matching subschema's
errors are located at the object (`required` at `""`), no error of its own is
added, and the members the subschema evaluated count as evaluated for an
enclosing `unevaluatedProperties` (the example above accepts `radius`). A
subschema that fails contributes no annotations. Without errors collected,
validation stops at the first failing subschema; with `collectErrors` every
selected subschema reports. Subschemas are addressable like any other:
`#/propertyDependencies/kind/circle` is a valid `$ref` target, and an `$id`,
`$anchor` or `$dynamicAnchor` inside one is registered. With the option set, an entry
that is not an object, or a subschema that is not a schema, is a compile error; a
keyword value that is not an object is ignored, as it is for `dependentSchemas`.

## `$query` — cross-field assertions

`$query` is a **Jaren extension keyword**: its value is a
[Jaren JSON Query](../json/docs/QUERY-FORMAT.md) document, compiled once at
schema compile time and evaluated per validation against the current instance
location. The instance is valid when the query result's
[effective boolean value](../json/docs/QUERY-FORMAT.md#22-effective-boolean-value-ebv)
is true. This gives JSON Schema the class of constraint it is notoriously bad
at — cross-field arithmetic, ordering, aggregate consistency, quantification —
through the query engine that already sits underneath the stack. Other
validators treat `$query` as an unknown-keyword annotation, so schemas using
it under a standard `$schema` stay portable; the constraint simply only
asserts here. A schema that declares the
[Jaren dialect](#checking-query-itself--the-jaren-2020-12-dialect) instead
asks other validators to refuse it rather than skip the constraint.

An invoice whose `total` must equal the sum of its line amounts:

```javascript
const validate = jaren.compile({
  type: 'object',
  properties: {
    lines: { type: 'array', items: { type: 'object' } },
    total: { type: 'number' }
  },
  $query: { $eq: ['$.total', { $sum: '$.lines[*].amount' }] }
});

validate({ lines: [{ amount: 12.5 }, { amount: 7.5 }], total: 20 }); // true
validate({ lines: [{ amount: 12.5 }, { amount: 7.5 }], total: 21 }); // false
```

Date ordering (`$le` compares strings by code points, QUERY-FORMAT §8.4 —
exactly right for ISO dates):

```javascript
jaren.compile({ $query: { $le: ['$.start', '$.end'] } });
```

Quantification over items:

```javascript
jaren.compile({
  $query: { $every: { l: '$.lines[*]' }, $satisfies: { $gt: ['$l.qty', 0] } }
});
```

Two external parameters are bound on every evaluation: `root` — the instance
root — and `path` — the current instance location as a JSON pointer string.
(The JSLT template layer reserves the same two names with one twist: its
matching language is JSONPath, so its `path` is an RFC 9535 *normalized
path*, not a pointer — see [JSLT-FORMAT §8.2](../json/docs/JSLT-FORMAT.md).)
So a subschema can reach across the document:

```javascript
jaren.compile({
  type: 'object',
  properties: {
    lines: {
      type: 'array',
      items: {
        type: 'object',
        // every line's currency must match the document-level currency
        $query: { $eq: ['$.currency', '$root.currency'] }
      }
    }
  }
});
```

Semantics and composition:

- `$query` works at **any subschema level** and composes like every other
  keyword: under `properties`/`items` the query's `$` is that location's
  value, `$path` its pointer (`/lines/0`, ...), `$root` the whole document.
- A bare JSONPath string is the degenerate query: `{ "$query": "$.approved" }`
  asserts the **EBV** of that member, not its mere existence: existence would
  let `$.approved` pass on a literal `false`, exactly the case the constraint
  means to reject (missing → empty sequence → false either way).
- `$query` is a **validation keyword**, so under 2019-09 and 2020-12 it
  asserts as a sibling of `$ref` (both apply together). Under draft-07 the
  `$ref`-overrides-siblings rule stands, so a `$query` written beside a `$ref`
  is ignored on that node.
- Query **runtime** errors that judge the instance (`JQ2001` to `JQ2005` and
  `JQ2008` — e.g. arithmetic on a non-number, the EBV of a multi-item result,
  an item a schema literal rejects) are validation **failures**; in
  `collectErrors` mode the error params carry the `code` and the query
  `docPath`. Every other runtime refusal is thrown, never reported as a
  failure that `not` would turn into success: it decides nothing about the
  instance. These are the execution limits — `JQ2009`, a descendant segment
  (`$..`) over a value nested deeper than 1000 levels, and `JQ2007`, a
  `$range` materializing more than 1,000,000 items. *Upgrade: the deep
  instance overflowed the call stack with an uncoded `RangeError`; the long
  `$range` reported a failure, so `not` answered `true`.* A query document
  that does not compile fails fast at `compile()` with a `SchemaCompileError`
  carrying the query compiler's own code — `JQ0002` for an unknown operator,
  `JQ0005` for a free external other than `root`/`path`, every code of
  [QUERY-FORMAT §10](../json/docs/QUERY-FORMAT.md) — and a `docPath` that
  locates the refused place under the `$query` keyword
  (`#/properties/total/%24query/%24ge/1`); the query
  compiler's own error is its `cause`. *Upgrade: both threw a plain `Error`
  with no `code` (`invalid '$query' document at …: JQ0002: …`, the code only
  on `cause`, and `'$query' cannot bind external 'x'` with none at all).*
  A compile refusal names its place one way, as `docPath`: a JSON Pointer
  into the document the place lies in, every token escaped, as a URI
  fragment — alone (`#/…`) for a place of the schema it compiles, whichever
  step refuses it and whether or not the schema has an `$id`; after that
  document's URI for a place in another document the validator holds, or in
  a schema handed as `compile`'s second argument
  (`https://x.test/other#/properties/a/%24query`). An embedded resource (a
  subschema with an `$id` of its own) is a place of its document: inside
  `$defs: { n: { $id: 'https://x.test/n', … } }` a refused `$query` is at
  `#/%24defs/n/properties/a/%24query`, never at `https://x.test/n#/…`. A
  refusal the first call that reaches a place throws names the place the
  same refusal names when `compile()` throws it. A reference that resolves to
  nothing (`JK0008`, `JK0009`), one read through an identifier two places
  declare (`JK0012`) and a loop of references (`JK0001`, at the reference
  that closes it) are located at the reference; the message ends with
  ` at <docPath>`. *Upgrade: inside an embedded resource a `$query`,
  `$recursiveRef`, `$dynamicRef`, keyword-value (`JK0013`, `JK0014`),
  `format` (`JK0015`), vocabulary (`JK0016`) or depth (`JK0017`) refusal, and
  a reference resolved on first use, named the place by that resource's URI
  (`https://x.test/n#/properties/a/%24query`, now
  `#/%24defs/n/properties/a/%24query`); below a pointer `$ref` resolved on
  first use the pointer's tokens stood as the reference wrote them
  (`#/$defs/n/…`, now `#/%24defs/n/…`; in a held document
  `https://held.test/root.json#/$defs/a/%24ref`, now `…#/%24defs/a/%24ref`);
  `JK0017` named a place of the compiled schema by its absolute URI
  (`https://github.com/jklarenbeek/jarenjs#/properties/a/…`, now
  `#/properties/a/…`); and `JK0001`, a `$dynamicRef`'s or `$recursiveRef`'s
  `JK0009`, a contested identifier's `JK0012`, a held subschema's malformed
  `$id` and a second-argument schema's unresolved reference had no
  `docPath`. A reader that compares a `docPath` compares the new spelling;
  the messages change with it. Before that, a `$query`, `$recursiveRef` or
  `$dynamicRef` refusal named a place of the compiled schema by the schema's
  absolute URI, and `JK0008`/`JK0009` had no `docPath`.*
- Schema literals inside the query (`$valid`/`$assert`/`$as`,
  QUERY-FORMAT §8.11) compile against the **same validator instance**, so
  their `$ref`s resolve to your `addSchema` registrations. The bridge
  (`createTypeTestCompiler`) accepts nothing (a fresh default instance), a
  `JarenValidator` instance, or a zero-arg factory, and probes the compiled
  validator's return shape **once per schema literal** — so even a
  `collectErrors` instance is unwrapped into a boolean predicate.

A schema literal in `$query` has its own document scope; its local `$ref`s do
not reach the enclosing schema's `$defs`. Register shared schema documents with
`addSchema` and reference their IDs. Recursive compilation through such a query
literal is refused at compile time instead of repeatedly opening another root;
ordinary recursive `$ref` validation remains supported.

### Validating without the query vocabulary — `@jarenjs/validate/core`

`$query` brings the query engine with it: a bundle that imports
`@jarenjs/validate` holds the compiler of every query a schema could carry,
about 110 KB minified, even when no schema it compiles spells `$query`.
`@jarenjs/validate/core` exports the same names, and a `JarenValidator` that
compiles every keyword but `$query`. A bundle that imports only the core holds
no query engine. A `$query` the core validator meets is refused where it is
spelled (`JK0018`), never skipped, so a constraint is not dropped silently.
The validator of `@jarenjs/validate` is the core validator with the query
vocabulary added (a subclass), so code typed against the core accepts it.

```javascript
import assert from 'node:assert/strict';
import { JarenValidator } from '@jarenjs/validate/core';
import { JarenValidator as QueryValidator } from '@jarenjs/validate';

const validate = new JarenValidator().compile({
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', minLength: 1 } },
});
assert.equal(validate({ id: 'a' }), true);
assert.equal(validate({ id: '' }), false);

const range = { type: 'object', $query: { $gt: ['$.end', '$.start'] } };
assert.throws(() => new JarenValidator().compile(range), { code: 'JK0018' });
assert.equal(new QueryValidator().compile(range)({ start: 1, end: 2 }), true);
assert.equal(new JarenValidator().hasQueryVocabulary, false);
assert.equal(new QueryValidator().hasQueryVocabulary, true);
```

`hasQueryVocabulary` says which of the two a validator is. A `$query` behind
a `$ref` compiles when the reference is first applied, so a host holding a
document whose schemas may spell one reads it to refuse that `$query` up
front. The normalizer has the same pair: `@jarenjs/validate/normalize` checks a
default on the validator that compiles `$query`, and
`@jarenjs/validate/normalize/core` checks it on the core validator, which
cannot judge a `$query` and fills the default. Both entries export the same
names, and `compileNormalizer` and `unfilledDefaults` take the validator
class to check on as a third argument.

### Checking `$query` itself — the Jaren 2020-12 dialect

A schema a model authored is input like any other, and a malformed `$query`
in it should be caught by validating the schema, not first by `compile()`.
Under the standard dialects a meta-schema cannot do that: `$query` is an
unknown keyword there, so any value passes. `@jarenjs/refs/jaren-2020-12`
ships a dialect that can. Its meta-schema
(`https://jarenjs.dev/schemas/2020-12/schema`) is the 2020-12 meta-schema plus
one vocabulary, `https://jarenjs.dev/schemas/2020-12/vocab/query`, whose
meta-schema checks every `$query` value — at the root and in every subschema —
against the query grammar `@jarenjs/json` publishes
(`@jarenjs/json/schemas/jaren-query.schema.json`, bundled as is). Author the
schema with that `$schema`, check it, then compile it:

```js
import { JarenValidator } from '@jarenjs/validate';
import jaren2020, { dialect } from '@jarenjs/refs/jaren-2020-12';

const jaren = new JarenValidator({ collectErrors: true })
  .addMetaSchema([...jaren2020], dialect);
const checkSchema = jaren.compile({ $ref: dialect });

// A schema as a model might author it
const authored = {
  $schema: dialect,
  type: 'object',
  properties: { start: { type: 'string' }, end: { type: 'string' } },
  $query: { $le: ['$.start', '$.end'] }
};
console.log(checkSchema(authored).valid);

// The same schema with a misspelled operator in a subschema
const broken = { ...authored, properties: { period: { $query: { $lte: ['$.start', '$.end'] } } } };
const { valid, errors } = checkSchema(broken);
console.log(valid, [...new Set(errors.map(e => e.instancePath))].filter(p => p.endsWith('/$query')));

const validate = jaren.compile(authored);
console.log(
  validate({ start: '2026-01-01', end: '2026-12-31' }).valid,
  validate({ start: '2026-12-31', end: '2026-01-01' }).valid
);
```

```text
true
false [ '/properties/period/$query' ]
true false
```

- **Compiling is unchanged.** `$query` asserts under every dialect — this one,
  plain 2020-12, any other draft, no `$schema` at all, and a custom
  meta-schema whose `$vocabulary` leaves it out — so a schema answers the same
  whichever of them it declares. The dialect inherits 2020-12's keywords and
  its annotation-only `format`.
- **The grammar is structural.** It accepts every query in the query
  format's valid corpus and every `$query` this package's tests compile; the
  compiler stays authoritative for what a grammar cannot say, and
  `compile()` still refuses those: a free external other than `root` and
  `path`, variable scoping, the JSONPath segments after a variable. Schema
  literals inside a query (`$valid`/`$assert`/`$as`) are not meta-validated.
- **The vocabulary is required** (`true` in `$vocabulary`), so a validator
  that honours `$vocabulary` and does not implement `$query` refuses a schema
  declaring this dialect instead of silently skipping its constraints. Keep a
  standard `$schema` where a schema must run elsewhere too.
- **One spelling: `$query`.** The dialect does not add an unprefixed `query`
  alias. A bare `query` is an annotation today under every dialect, so an
  alias could only be scoped to this one, and then the same keyword would
  assert or not depending on a `$schema` line that embedding (a `$defs`
  entry, a contract's operation schema) routinely drops — a constraint that
  silently stops asserting. `$query` asserts everywhere.
- **`data` and `$data` are not in the vocabulary.** `data` is
  json-everything's keyword and has its own published vocabulary
  (`https://docs.json-everything.net/schema/vocabs/data-2023`). An Ajv-style
  `$data` stands in another keyword's value (`"maximum": { "$data": "1/max" }`),
  which only a rewrite of that keyword's own meta-schema could describe, so
  a schema using it fails meta-validation under this dialect exactly as under
  plain 2020-12.

## Compatibility settings

These options decide answers that differ between validators, between JSON
Schema drafts, or between Jaren and the library you are migrating from. Each
one is a deliberate default, and each one is worth setting explicitly in a
shared factory rather than inheriting.

| Option | Default | What it decides |
|---|---|---|
| `collectErrors` | `false` | Whether the compiled validator returns a boolean or `{ valid, errors }` |
| `skipErrors` | `!collectErrors` | Whether validation stops at the first failure |
| `lengthUnit` | **`'grapheme'`** | What `minLength`/`maxLength` count: `'grapheme'` clusters, `'codepoint'` code points (what JSON Schema, SQLite and PostgreSQL count) or `'utf16'` code units; see [below](#string-lengths-count-graphemes-by-default) |
| `useGrapheme` | **`true`** | The older spelling of `lengthUnit`: `true` is `'grapheme'`, `false` is `'utf16'`; `lengthUnit` wins when both are given |
| `formatAssertion` | auto by draft | Whether `format` asserts or only annotates |
| `contentValidation` | auto by draft | Whether `contentEncoding`/`contentMediaType` assert |
| `propertyDependencies` | **`false`** | Whether the proposed `propertyDependencies` keyword asserts or is an unknown keyword |
| `relativePointerDialect` | **`'handrews-01'`** | Which Relative JSON Pointer grammar `data`, `$data` and the `relative-json-pointer` format speak; `'bhutton-00'` also accepts index manipulation (`0+1`, `1-1/name`, `0-1#`) |
| `maxReferenceDepth` | **`256`** | How many levels of schema the references one validation enters may nest before it throws `JK2001`, each weighing the levels between it and the schema it enters back into; fixed by default so every host answers alike, raising it lets the host's call stack decide again, which refuses `JK2001` too where it gives out; `compileNormalizer` takes it too |
| `maxSchemaDepth` | **`128`** | How many levels deep one compile may nest subschemas before it throws `JK0017`; fixed by default so every host answers alike, raising it lets the host's call stack decide again; `compileNormalizer` takes it too |

### The return shape is `collectErrors`

`collectErrors` is the switch between the two default return shapes, and it is
off by default (the `outputFormat` option replaces both with a JSON Schema
standard output; see [Standard output formats](#standard-output-formats)):

```javascript
new JarenValidator().compile(schema)(data);
// => true | false

new JarenValidator({ collectErrors: true }).compile(schema)(data);
// => { valid: false, errors: [ /* ValidationError */ ] }
```

In TypeScript the collect-mode result is discriminated by `valid`:
`{ valid: true, errors: [] }` or `{ valid: false, errors: ValidationError[] }`.
It carries no copy of the data, so it cannot narrow the data's type. The
collector's `narrow(data)` answers the same validation with the data itself as
`value` on the valid branch, typed by the `T` of `compile<T>(schema)`, so one
call gives both the errors and the narrowed data:

```typescript
const check = new JarenValidator({ collectErrors: true }).compile<User>(userSchema);
const result = check.narrow(input);
if (result.valid) save(result.value);       // result.value is User
else repair(result.errors);                 // ValidationError[]
```

The plain call's answer is unchanged, and a caller that does not use `narrow`
pays nothing for it; the boolean mode's `compile<T>(schema)` is itself the
`data is T` type guard. *Upgrade: the result used to type `valid` as `boolean`,
with `ValidationError[]` on either branch; `CompiledCollector` now takes the
`T` of the compile (`CompiledCollector<T>`, default `unknown`).*

Setting `collectErrors: true` implies `skipErrors: false` (collecting errors
means recording them), so you do not need to set both. Set `skipErrors`
yourself only to keep first-failure short-circuiting while still collecting.

The list holds each distinct error once, in the order the validation first
raised it: an error the same as one the list holds already (the same
`keyword`, `instancePath`, `schemaPath` and `params`) is not kept again. A
collecting validation tries every branch of a `oneOf`, and the branches of an
`anyOf` up to a match, and branches that enter one definition on one member
through references give again what it answered, errors included; so the list
grows with the document and the schema, not with the branches tried to the
power of the nesting. Nothing else bounds it: no error is left out for the
count. *Upgrade: the list kept an error once per branch that raised it or gave
it again, so a document broken a few phrases down a grammar of alternatives
returned mostly exact repeats, and `{ "allOf": [false, false] }` returned two
identical `allOf` errors (one now). The distinct errors and the order they
first appear in are as before; a caller that counts errors counts distinct
ones.*

Read errors from the returned object. The `JarenValidator` instance has no
`errors` property. A compiled function retains a legacy `errors` getter exposing
its internal last-call diagnostics; that getter is not the public
`ValidationError[]` result and should not be used as a request's error record.

Each `ValidationError` carries six fields:

```javascript
{
  keyword: 'format',                 // the JSON Schema keyword that failed
  instancePath: '/email',            // RFC 6901 JSON Pointer into the DATA
  schemaPath: 'https://…#/properties/email',  // absolute URI into the SCHEMA
  params: { format: 'email' },       // raw structured values, never prose
  msgid: 'format',                   // stable catalog key for i18n
  message: 'must match format "email"'
}
```

`schemaPath` names a place by the URI of the document holding it and a
fragment (`https://x.test/s.json#/properties/n`; the document itself
`https://x.test/s.json#`), whether a reference names that document with the
empty fragment or without it. *Upgrade: an `items` `$ref` naming a document
with an `$id`, its own or one the validator holds, without the empty fragment
(`{ "$ref": "https://x.test/s.json" }` in a `$defs` member) located an error
below it at `https://x.test/s.json/properties/n` (the document itself at
`https://x.test/s.json`), where the same item compiled in full located it at
`https://x.test/s.json#/properties/n`: such a document was built a second time
under that spelling. It is built once now, so the place of a schema a dynamic
anchor brings in, `…#/$def-anchor/<n>`, carries another number: `<n>` is a
running count of the places the compile holds, unique within that compile
only.* *Upgrade: a compile held a place for every schema of its validator; it
holds the ones it reaches now, so `<n>` is another, smaller number on a
validator that holds documents the compile does not read.*

Two notes for anyone diffing this against another validator's output. The
data location is `instancePath`, a **JSON Pointer string** — not the dotted
`dataPath` of Ajv v6, and not an array path. `parseJSONPointerPath` from
[`@jarenjs/json`](../json/README.md) converts it to the `(string|number)[]`
path shape that Zod's `issue.path` and most diffing tools use, narrowing
canonical array indexes to numbers:

```javascript
import { parseJSONPointerPath } from '@jarenjs/json';

parseJSONPointerPath('/items/0/id');   // ['items', 0, 'id']
```

And for `additionalProperties: false` and `unevaluatedProperties: false`, Jaren
points `instancePath` at the offending member (`/nested/extra`) where Ajv points
at the parent object — deliberate, and spec-truer (see below).

`allOf` keeps its branches' errors, because every branch must hold, so a branch that fails deep inside reports its own fault and then one `allOf` error at the schema that holds the keyword, once per failing branch. A `false` branch reports nothing but that wrapper, so dropping every `allOf` error would hide it. A consumer that wants one issue per fault drops a wrapper only when an error from one of its own branches was reported since the previous wrapper at that location:

```javascript
const withoutWrappers = (errors) => errors.filter((e, i) => {
  if (e.keyword !== 'allOf') return true;
  let from = i;
  while (from > 0 && !(errors[from - 1].keyword === 'allOf'
    && errors[from - 1].schemaPath === e.schemaPath
    && errors[from - 1].instancePath === e.instancePath)) from--;
  return !errors.slice(from, i).some((x) => x.schemaPath.startsWith(`${e.schemaPath}/allOf/`));
});
```

It never hides the only trace of a failure; a branch reached through `$ref` reports under the referenced schema, so its wrapper is kept as well.

A member name is one pointer token, so `/` and `~` inside it are escaped as
`~1` and `~0`: the member `a/b` is `/a~1b`, and a relative `$data` reference
walks back up from that same escaped location. *Upgrade: these names used to
appear unescaped (`/a/b`), which read as two nested members and made a
`$data` reference from such a member resolve against the wrong location.*

One rule locates every failure: at the instance its failing subschema or
assertion is applied to. A subschema's errors, and any relative `$data` reference
inside it, are located at the instance the subschema applies to.

- **A subschema applied to a member or an element fails there.** `properties`,
  `patternProperties`, `additionalProperties` and `unevaluatedProperties` apply
  their subschema, `false` included, to each member they reach, so
  `additionalProperties: false` and `unevaluatedProperties: false` report each
  member they refuse at that member (`/x`), and the schema forms report what they
  find wrong there (`type` at `/q`, beside `unevaluatedProperties` at `/q`).
  `items`, `prefixItems`, `additionalItems` and `unevaluatedItems` apply theirs to
  each element: `unevaluatedItems` reports at the element, `items: false`, a
  `false` position and `additionalItems: false` report their one `items` error at
  the first element they refused (`/2`); where only schemas refused elements,
  their errors sit at those elements and the one `items` error at the array.
- **An assertion about the object or array itself fails at the object or
  array.** `required`, `minProperties`, `maxProperties`, `dependentRequired`, the
  array form of draft 7 `dependencies` (a failed entry reports the keyword
  `dependencies`), `propertyNames` (a member name is no instance), `minItems`,
  `maxItems`, `uniqueItems`, `contains`, `minContains` and `maxContains` report at
  `""` for the root. `dependentSchemas`, `propertyDependencies` and the schema
  form of `dependencies` apply to the object that holds the trigger member, so
  their errors sit at that object too (`required` at `""`, not at `/x`).
- **`params` name the members involved**, so nothing is lost where a failure
  sits at the object: `additionalProperty` and `unevaluatedProperty` (the member
  name), `unevaluatedItem` (the index), `property` and `missingProperty`
  (`dependentRequired` and a `dependencies` list: the member that is present and
  the first one the object lacks), and `propertyName` on each error a
  `propertyNames` subschema raised (`maxLength` at `""` with `{ limit: 1,
  propertyName: 'ab' }`).

*Upgrade: the trigger member's location (or the parent's, for unevaluated
members) was handed to a dependency or unevaluated subschema, so a `$data`
reference inside it resolved against the wrong place, and the array form of
`dependencies` reported the dependent member's name as its keyword.*
*Upgrade: `unevaluatedProperties` and `unevaluatedItems`, both forms, reported at
the object or array that holds the member or item (`""`), and `items: false`,
a `false` position and `additionalItems: false` at the array; they report at the
member or element now (`/x`, `/2`). `dependentRequired` and a `dependencies` list
reported at the member that is present (`/a`); they report at the object now
(`""`), the member still in `params.property`. A `propertyNames` failure named
the member nowhere; its errors carry `params.propertyName` now. A consumer that
read the member from `params` and joined it to the holder's `instancePath` reads
`instancePath` as it is. `params` of `unevaluated*` used to be empty, so two
failing members read alike.*

Collected errors carry what every keyword found. Beside a failed sibling,
`unevaluatedProperties` and `unevaluatedItems` still report the members and
items nothing evaluated (`{ "properties": { "a": { "type": "string" } },
"unevaluatedProperties": false }` on `{ "a": 1, "x": 1 }` reports `type` at
`/a` and `unevaluatedProperties` naming `x`); a member a sibling matched counts
as evaluated even when its subschema failed, so it is reported once, by that
sibling. Every failing `$data` and `data` keyword reports its own error, and
the item walk reports failing items past `maxItems`. The recording output
formats (`basic`, `detailed`, `verbose`, `list`, `hierarchical`) record the
same units. The answer is the boolean mode answer in every case, and `flag`
output is unchanged. *Upgrade: a failed sibling silenced
`unevaluatedProperties`/`unevaluatedItems`, collection stopped at the first
failing `$data`/`data` keyword, and the item walk stopped at `maxItems` (where
a `contains` that only an item past it matched also reported a `contains`
failure), so the collected error lists and the output formats' error units,
and their counts, grow; `verbose` used to list such an `unevaluatedProperties`,
`unevaluatedItems` or `$data` keyword unit as passing.* *Upgrade: beside
`contains`, the element walk refused with no error of its own: `{ "prefixItems":
[false], "contains": {} }` on `[1]` answered `valid: false` with no errors at all,
and `{ "items": { "type": "string" }, "contains": {} }` on `[1]` reported `type` at
`/0` and no `items` error. It reports its `items` error as it does without
`contains` (at `/0` for the first, at `""` beside the second's `type`), so such
lists grow by one.*

A reference from `items`, `prefixItems` or a tuple form back to a schema that is
still being compiled (`{ "type": "array", "items": { "$ref": "#" } }`, or a cycle through
two definitions) resolves when it is first used, like every other recursive `$ref`.
*Upgrade: compiling it built the enclosing schema again until the call stack ran out,
which took milliseconds and, in collecting mode, threw `Object at '…#/items' is already created`.*

An inconsistent count pair (`minItems` above `maxItems`, `minProperties` above
`maxProperties`) compiles, like a `minimum` above a `maximum`, and no instance of that
type passes it; inside a `not` or an `anyOf` branch it is satisfiable. *Upgrade: it was a
compile error.*

A schema whose `$ref` leads back to itself without reading the instance is refused when
the schema is compiled, with a `SchemaCompileError` whose `code` is `JK0001`. A reference
to itself (`{ "$ref": "#" }`, with or without siblings,
`{ "properties": { "a": { "$ref": "#/properties/a" } } }`, or a `$defs` entry that refers to
itself) fails with `JK0001: $ref cycle: <id> refers to itself and never reads the instance`;
a ring of definitions fails naming every hop, `JK0001: $ref cycle: <a> -> <b> -> <a> never
reads the instance`, whether or not anything refers to the ring. Its `docPath` is the
`$ref` that closes the loop (`#/properties/a/%24ref`; `#/%24defs/b/%24ref` for a ring
`a` -> `b` -> `a` entered at `a`), and the message ends with it. A ring of top-level
registrations is refused by `addSchema`, where the second member is added; a ring inside
a registered document is refused when something compiled reaches it, and does not affect
other compiles. In a document that declares no draft, a ring only one reading makes (an
`$id` beside a `$ref` sets its base from 2019-09 on, not before) is refused by the
compile that reads it so, not by `addSchema`. *Upgrade: `addSchema` refused a ring only
the 2019-09 reading made, so a document registered after another closed it was refused
although a draft-07 compile over them answered (registered in the other order, it
already did).* *Upgrade: a reference to itself used to overflow the call stack when it validated, and a
loop through other references compiled to the empty schema and answered `true`; the
refusal was a plain `Error` whose message began `$ref cycle:`.*
A root schema is refused the same way when the loop runs through the in-place applicator
it evaluates first on every instance: `{ "allOf": [{ "$ref": "#" }] }` fails with
`JK0001: $ref cycle: <id># -> <id>#/allOf/0 -> <id># never reads the instance`
(the rule is in [ERROR-MESSAGES.md §9](docs/ERROR-MESSAGES.md#9-coded-refusals)).
*Upgrade: it compiled, and every validation overflowed the call stack.* A loop that only
some instances reach still compiles and answers every instance that does not reach it —
`{ "anyOf": [{ "type": "string" }, { "$ref": "#" }] }` accepts `"a"` — and a reference that
passes through `properties`, `items` or another applicator that descends into the
instance before it comes back is recursion and is unchanged.
A place a pointer names below an identifier is that place, not the identifier's
schema: a chain of references through two places below one `$id`
(`#/properties/y/$defs/a` → `#/properties/y/$defs/b`) is no loop, below an `$id` that
names a URI or below a fragment-only one (`#thing`). *Upgrade: every place a pointer
named below an identifier was taken for the identifier's own schema, so such a chain was
refused `JK0001` (`…/thing.json# refers to itself and never reads the instance`), as was a
held document's place below a fragment-only `$id` reached by a pointer, and with it the
strict profile of such a document; a loop now names each place
(`…/thing.json#/$defs/a -> …/thing.json#/$defs/b -> …`).*

Documents can be added in any order: a resource embedded in one
(`$defs: { e: { $id: 'https://x.test/e.json' } }`) is found by a reference
that a document added before it makes. *Upgrade: such a reference used to stay
unresolved, and compiling failed `Can not resolve schema for
'https://x.test/e.json#'`.* A place `addSchema` cannot register — an `$id` or a
`$ref` that is no URI reference, an identifier the document declares twice — does
not end the registration: the rest of the document is registered, the compile that
reads the place refuses it (`JK0010`), what lies below a refused identifier is not
registered, and an identifier declared twice is refused `JK0012` by the compile that
reads it (below); a ring of
references in such a document is refused by the compile that reaches it (`JK0001`),
not by `addSchema`, so what else it holds answers. *Upgrade: the registration ended at
such a place, so a compile naming an identifier declared after it was refused `JK0009`
naming that identifier.*

A compile reads what it reaches of the documents its validator holds: its own schema
whole, and of each held document the places its references lead to, with what those
places reference in turn. It resolves those and builds them, with the held schemas that
bring one of them into being when they compile (the registered document around it, and a
schema whose `items` is a lone `$ref` to it: each is built without what else it
references), and nothing else the validator holds, so what a compile costs follows its
schema and what it references, not how much is held; a document held through
`addMetaSchema` is read the same way. A held
document's reference that nothing resolves is therefore refused by the compile that
reaches it, when it compiles, at the reference's own place: with
`{ "$id": "https://h.test/b.json", "properties": { "x": { "$ref": "https://h.test/missing.json" } } }`
held, `compile({ "$ref": "https://h.test/b.json" })` is refused `JK0009` with the `docPath`
`https://h.test/b.json#/properties/x/%24ref`, and every compile that does not reach it
answers. A reference may name a place no registration walks, a schema below a keyword no
draft defines: an operation's schema in a contract document
(`…#/operations/thing.get/input`), a member of `components/schemas` in an OpenAPI
document, a place under `x-defs`. A compile that reaches such a place walks it then, as a
registration walks a document, and reads what it reaches like any other place; a
reference of it that nothing resolves is refused naming its own place
(`…#/x-defs/a/properties/n/%24ref`). An object that only looks like a reference is none
in a held document: `$ref`-shaped data in a `const`, an `enum` or a `default`, and one
below such a keyword that no reference names. A few compiles still read every held
schema, as every compile did, and are refused, without a place, for any held reference
nothing resolves: one whose own schema holds a `$ref`-shaped object that is no reference
of it (data, or one below a keyword no draft defines); one that reaches a `$ref` that is
no URI reference, or one `$ref` object held at two places whose bases give it two
targets; one that reaches a place no registration walked that declares an `$id` of its
own, or that lies under an `$id` setting another base than its document's (through that
identifier it is read by what it reaches); and one that reaches a place a registration
left unread — an identifier declared twice, or a `propertyDependencies` the registration
did not read as a keyword — with a reference below it. And a registered document whose
own `$id` is no URI reference still refuses every compile (`JK0010`).
*Upgrade: every compile read every schema its validator held. One held document with a
reference nothing resolved therefore refused every later compile on the validator,
`compile({ "type": "object" })` and `compile(true)` among them, with `JK0009` and no
`docPath`; so did a held document whose root `$id` is only a fragment and that holds a
pointer `$ref`, and one whose `$query` holds a schema literal (`JQ0009`, "recursive schema
compilation"), each for compiles that never read it. Those compiles answer now, and the
refusal of the compile that does reach the reference names the holder's place. A pointer
and a whole-document reference to one document nothing holds threw a `TypeError` from
`compile`; it is `JK0009` at the `$ref`. A held document whose root is named by a
relative draft-04 `id` (read where its dialect names no draft) was refused `JK0009` when
referenced as a whole or at a place under its root, its pointers read against the
compiling schema's URI; it answers as the document compiled directly.*

A reference that resolves to no schema the validator holds — a document nothing
registered or loaded, or a pointer that misses in a held one — is refused with a
`SchemaCompileError` whose `code` is `JK0009`, naming the reference and the repair:
`compile({ "$ref": "nope.json" })` fails with `JK0009: Can not resolve schema for
'https://github.com/jklarenbeek/nope.json#': no schema the validator holds has that URI;
register it with addSchema, load it with compileAsync, or fix the reference at #/%24ref`, and
`{ "$ref": "#/$defs/missing" }` with `…: '/$defs' is not a schema in
'https://github.com/jklarenbeek/jarenjs#'; fix the pointer at #/%24ref`. It is refused where it was
refused before: when the schema compiles, or, for a reference resolved on first use, by
the first call that reaches it. *Upgrade: these were plain `Error`s whose messages read
`Can not resolve schema for '<uri>'`, `The root of reference: '$ref': '<uri>', is not
found in init-cache` and `The '<pointer>' is not a valid schema in '<uri>'`; the message
now begins with the code and ends with the repair.*

A `$dynamicRef` or `$recursiveRef` whose target nothing resolves — a document
nothing holds, a pointer that misses, an anchor no schema declares
(`"$dynamicRef": "#nope"`) — is refused `JK0009` the same way by the first call that
reaches it; an instance that does not reach it answers (an output format runs every
branch, so there every instance that reaches the applicator reaches it). *Upgrade: such
a reference answered `false` on every instance that reached it, so `not` around it
answered `true` for everything; a `$recursiveRef` other than `"#"` answered `true`; and
`"$dynamicRef": "#nope"` was refused `JK0001` as a loop that never reads the instance.*

`$recursiveRef` is a keyword where the document declares 2019-09 and `$dynamicRef`
where it declares 2020-12; in a document that declares another draft each is an unknown
keyword, which applies nothing whatever its value; a document that declares no
draft reads both, and so does one whose `$schema` names no draft this package knows
(a vocabulary metaschema, OpenAPI 3.1's dialect), which the other declared-draft gates
read as draft-07. *Upgrade: `{ "$schema": "https://json-schema.org/draft/2020-12/schema",
"type": "object", "properties": { "p": { "$recursiveRef": "#" } } }` applied the root to
`p` and rejected `{ "p": 1 }`; a value nothing resolves was refused `JK0009` (`JK0010`
when no URI) and a root `"$recursiveRef": "#"` `JK0001`; a `$ref` beside it in 2020-12
asserted the root too; a `$dynamicRef` in a draft-07 or 2019-09 document applied its
target the same way.*

2019-09 defines `$recursiveRef` only as `"#"` and lets another value be an error: read
as 2019-09 (the place's `$schema`, or the compile's), another value is refused
`JK0011` by the call that reaches it, naming the `$ref` that applies the schema it
names: `{ "$recursiveRef": "#/$defs/x" }` under `properties.a` fails with `JK0011:
$recursiveRef '#/$defs/x' is defined only as "#"; to apply the schema it names, write
$ref '#/$defs/x' at #/properties/a/%24recursiveRef`. A document that declares no
draft, compiled as another draft, applies nothing for a value that names a held schema,
and refuses one nothing resolves `JK0009`. *Upgrade: read as 2019-09 such a value applied nothing (with
`$defs: { x: { type: 'string' } }`, `{ a: 1 }` answered `true`), or was refused `JK0009`
or `JK0010` with a repair that led there.*

A `$ref`, `$dynamicRef`, `$recursiveRef` or `$id` (`id`) that is no valid URI reference —
`http://[x`, a port past 65535 — is refused `JK0010`, naming the keyword, the text and
where it sits: `compile({ "$ref": "http://[x" })` fails with `JK0010: $ref 'http://[x' is
not a valid URI reference; correct it, percent-encoding any character a URI does not
allow at #/%24ref`. It is refused where the text is read: when the schema compiles, by
the first call that builds a registered document's subschema holding it, and, for a
`$recursiveRef` other than `"#"` in a document that declares no draft, by the call that
reaches it (read as 2019-09 it is `JK0011`). *Upgrade: these threw an
uncoded `TypeError` (`ERR_INVALID_URL`, `Invalid URL`); a malformed `$recursiveRef`
answered `true`.* A pointer fragment whose `%` starts no escape (`#/properties/a%b`;
the member `a%b` is `#/properties/a%25b`) is such a reference, refused `JK0010` where
it is read. *Upgrade: a held document holding one made every compile on the validator,
`compile({ type: 'string' })` included, throw an uncoded `URIError` (`URI malformed`),
as did the document compiled directly.*

A root `$id` that is a relative reference names the schema by that reference resolved
once against the base it is read under (the `origin`, by default
`https://github.com/jklarenbeek/jarenjs`): `compile({ "$id": "sub/s.json", … })` holds
the schema at `https://github.com/jklarenbeek/sub/s.json`, and `#/$defs/s` or
`s.json#/$defs/s` inside it resolve there. *Upgrade: a root `$id` with a directory
segment (`sub/s.json`) was resolved a second time against itself, and the compile threw
an uncoded `Error` ("JSON Schema MUST be a boolean or Object Type").*

`addSchema` holds a document as the same document compiled with the URI it is held
under as its root `$id`. A relative root `$id` is resolved once, against the key, or
against the `origin` when there is none, as a compile resolves a reference to it:
`addSchema({ $id: 'sub/t.json', type: 'string' })` holds it at
`https://github.com/jklarenbeek/sub/t.json`, which `$ref: 'sub/t.json'` names (and
`getSchema('sub/t.json')` still answers it). A root that declares no identifier is
named by its key (a key without a fragment), so `addSchema({ definitions: { x: { type: 'integer' } }, properties:
{ y: { $id: 'thing', definitions: { x: { type: 'string' } }, properties: { z: { $ref:
'#/definitions/x' } } } } }, 'http://example.com/root.json')` reads `z` as a string, as the
document with `$id: 'http://example.com/root.json'` does; a root `$ref`, beside the key or
beside a root `$id`, resolves against the document; a document `compileAsync` loads is
named by the URI it was loaded from. A fragment-only root `$id` (`#node`) is such a
relative reference: it names the document by the key (or the `origin`) and the name,
`…/key.json#node`. `compile` reads such a document alike: `compile({ $id: '#root',
definitions: { s: { type: 'string' } }, properties: { a: { $ref: '#/definitions/s' } }
})` resolves its pointers against the `origin` (a root `$id` such as `…/r.json#root`
against `…/r.json`), where no other schema the validator holds has that URI, and answers
`{ a: 's' }` true, `{ a: 1 }` false. *Upgrade: such a compile was refused `JK0009`
(`https://github.com/jklarenbeek/jarenjs#/definitions/s` is not held).* Such a document
is built once, under the URI of its document, where its places are: an error below its
root is located at `https://x.test/n.json#/properties/a` for `$id:
'https://x.test/n.json#root'`, and its name is that one schema, which a `#` after it
does not name (`$ref: 'https://x.test/n.json#root#'` is refused `JK0009`, as
`…/n.json#root##` is). *Upgrade: it was built three times (under `…#root`, `…#root#`
and `…#`), an error below its root was located at the name followed by a pointer
(`https://x.test/n.json#root/properties/a`), and a `$ref` spelling any identifier that
holds a fragment with a `#` after it (`…/n.json#root#`, or `…/doc.json#foo#` for a nested
`$id: '#foo'`) answered by that identifier's schema. An anchor on the root of an
embedded resource is that resource too: its references read against the resource's
base (`$ref: 'leaf.json'` below `$id: 'sub/e.json', $anchor: 'top'`, reached by
`…/sub/e.json#top`, was read against the `origin`, refused `JK0009` or answered by a
`leaf.json` held there), and an error below the root of a resource an anchor names, a
document's root included, is located at the resource's places (`…/sub/e.json#/properties/p`,
not `…/sub/e.json#top/properties/p`; `…/2020-12/schema#`, not `…/2020-12/schema#meta`,
through the meta-schema's root `$dynamicAnchor`).* Held by `addSchema` where no
schema is held under the URI before its name (no key, or a key of another URI), such a
document is the document of its own references: its pointers, `#`, a `$recursiveRef: "#"`
and its plain names resolve inside it whatever a later compile holds under that URI, so after
`addSchema({ $id: '#root', definitions: { s: { type: 'string' } }, properties: { a: {
$ref: '#/definitions/s' } } })`, `compile({ definitions: { s: { type: 'number' } }, $ref:
'https://github.com/jklarenbeek/jarenjs#root' })` answers `{ a: 's' }` true and
`{ a: 1 }` false, as compiling the document does; an error below it is located below
its name (`…/jarenjs#root/definitions/s`), the URI before the name not being its own.
Such a location names no place a reference reaches: read as a URI its fragment is one
plain name nothing declares, so `$ref: 'https://github.com/jklarenbeek/jarenjs#root/definitions/s'`
is refused `JK0009`. A compile without `$id` is still its own document at the `origin`. *Upgrade: the
document's pointers named a place of whichever document a compile held under that URI:
that compile answered `{ a: 's' }` false and `{ a: 1 }` true, one with an `$id` of its
own, or whose document lacks the member, was refused `JK0009`, and a document held so
under `https://x.test/r.json#root` was refused `JK0009` by every compile that reached
it, or answered by a schema held under `https://x.test/r.json`; a `$recursiveRef: "#"` in
the fragment-only one read the compiling document.* A root draft-04
`id` (where no draft is declared) keeps naming the document. `getSchema` answers the object you added. *Upgrade: a relative root `$id` was
registered under its text, so a reference to it was refused `JK0009`
(`https://github.com/jklarenbeek/sub/t.json#` is not held); under a key, an embedded
relative `$id` was read against the `origin` (`JK0009` naming
`https://github.com/jklarenbeek/thing#/definitions/x`), as were the pointers and the
name of a document whose root `$id` is fragment-only; and a draft-07 or undeclared root
`$ref` beside a held document's root `$id` resolved against the document that compiled
it: refused `JK0008`, or, where that document holds the same pointer, answered by its
schema (`addSchema({ $id: 'http://k.test/s.json', $ref: '#/definitions/d', definitions: {
d: { type: 'string' } } })` then `compile({ definitions: { d: { type: 'integer' } },
properties: { p: { $ref: 'http://k.test/s.json' } } })` accepted `{ p: 1 }` and refused
`{ p: 's' }`; it now reads its own `d`).*

An identifier (`$id`, `$anchor`, `$dynamicAnchor`) names one schema. A schema being
compiled that declares one twice, or declares one that already names another schema
the validator holds, is refused `JK0012` when it compiles, naming both places:
`compile({ "$defs": { "a": { "$id": "x.json" }, "b": { "$id": "x.json" } } })` fails with
`JK0012: 'https://github.com/jklarenbeek/x.json#' is declared twice (first at
'#/%24defs/a/%24id'); give one of them another name at #/%24defs/b/%24id`. Where `TraverseOptions`
does not allow anchors, an `$anchor` or `$dynamicAnchor` declares nothing. *Upgrade:
these threw an uncoded `Error` ("Schema '…' for path '…' in '…' already exists"), as did
every `$anchor` below the root where anchors are not allowed.*

`addSchema` (and `compileAsync`, for a document it loads) registers a document that
declares one identifier at two places, or one that declares a nested identifier another
registered document declares; only the compile that reads such an identifier — a `$ref`
to it, a pointer or a chain of references through it, the other place's own reference
resolved against it — is refused `JK0012`, naming both places, when it compiles, or, for a
reference resolved on first use, by the first call that reaches it. Every other compile
answers: each place read by a pointer into its document, a reference the place the
validator holds under it makes against it, the whole document, any schema that reads
neither. Two places that are one object, or equal JSON read under one draft once `title`,
`description`, `$comment`, `examples`, `deprecated`, `readOnly` and `writeOnly` are set
aside, answer alike and are not refused (a `default`, `format` or `content*` difference
is one), and a nested `$id` that names a document registered under that key
reads the document. After
`addSchema({ $id: 'https://d.test/r.json', $defs: { a: { $id: 'x.json', type: 'string' }, b: { $id: 'x.json', type: 'number' } } })`,
`compile({ $ref: 'https://d.test/x.json' })` fails with `JK0012: 'https://d.test/x.json#'
names two schemas (in 'https://d.test/r.json', at '#/%24defs/a/%24id' and at
'#/%24defs/b/%24id'), and this compile reads it, which would answer by the one registered
first; give one of them another name`. *Upgrade: such a compile answered by the place
registered first (`'s'` `true`, `1` `false` here, whichever place was meant); give one of
the places another name, or reach it by a pointer
(`https://d.test/r.json#/$defs/b`).*

One validation nests the schema references it enters (a `$ref` resolved on first use, a
`$dynamicRef` or a `$recursiveRef`) at most 256 levels deep; one more throws a
`SchemaRuntimeError` whose `code` is `JK2001`, naming the reference, before the host's call
stack can overflow. A reference back into a schema that encloses it nests the levels between
them on every entry, so it weighs them: `{ "items": { "$ref": "#" } }` admits an array 256
levels deep, and `{ "items": { "items": … 99 levels … { "$ref": "#" } } }` one 299 levels
deep, where its bound sat at 25,600 levels, past the host's stack. The
`maxReferenceDepth` option moves the bound (`new JarenValidator({ maxReferenceDepth: 2000 })`,
which also bounds `validateSchema`); a value that is not a positive safe integer is refused
`JK0002` when a schema compiles. The default is fixed so the answer is the same on every
host; raising it lets the host's call stack decide again. Every
recursion passes such a reference, so the bound refuses an instance nested deeper than
the schema follows (an array 257 levels deep against `{ "items": { "$ref": "#" } }`) and an
instance that reaches a loop never reading it (`1` against the `anyOf` above). It throws
rather than failing, because a `false` under `not` would read as success. *Upgrade: such
an instance overflowed the call stack with an uncoded `RangeError`, and an instance
nested between the bound and the host's stack limit used to validate, and validates again
with `maxReferenceDepth` raised; the default is fixed so the answer is the same on every
host. A reference K levels below its target counted one, so the bound admitted 256 × K
levels (and a loop through two definitions twice the levels of a direct one): an instance
past 256 levels against such a schema, which answered where the host's stack held it and
overflowed it with an uncoded `RangeError` beyond, is refused `JK2001`, and validates again
with `maxReferenceDepth` raised. A reference one level below its target weighs one, so the
direct shapes refuse at the depth and with the message they did.*

A reference weighs the levels between it and its target only where the target encloses it;
one into a schema the compile already built, or built on first use beside it, weighs one. A
loop closed through such a schema is therefore bounded by its turns, not by the levels a
turn nests: two definitions referencing each other through 10 members each (`{ "$ref":
"#/$defs/a", "$defs": { "a": … 10 levels of properties.x … { "$ref": "#/$defs/b" }, "b":
… 10 levels … { "$ref": "#/$defs/a" } } }`) count one reference per turn of 20 levels, so
the count refuses an instance at 10 + 20 × 255 = 5,110 levels, and one nested less deeply
answers where the host's call stack holds it. Where the stack gives out first (such a
loop, a raised `maxReferenceDepth`, a small stack), the validation is refused `JK2001`
as well, in place of the host's own error: `validation nests schema references deeper
than this host's call stack holds, entered at http://depth.test/two# (nest the instance
less deeply, or give the process a larger stack)`, naming the outermost reference of the
nesting, the host's error its `cause`. That depth differs from host to host; the refusal
is raised once the stack has unwound to that reference, and the validators and
normalizers of the process answer afterwards as they did before the call. A normalizer
call is refused alike (`normalization nests …`). A validation whose stack gives out where
no schema reference is open (a schema compiled with `maxSchemaDepth` raised), or with too
little of the stack left at its outermost reference to raise the refusal (a host that calls
the validator from the bottom of its own recursion), still escapes as the host's error; the
count of open references is restored there too. *Upgrade:
such a validation escaped as the host's uncoded `RangeError`: code that caught a
`RangeError` around a validation now catches `JK2001`. When it was the first call of its
process it also left the count of open references raised and an anchor in the dynamic
scope, so later validations were refused `JK2001` at shallower depths than a fresh
process refuses them, and a later `$dynamicRef` could be answered by a schema of the
abandoned validation; neither is left behind now.*

One compile nests subschemas at most 128 levels deep, whatever keyword holds each level
(`properties`, `items`, `allOf`, `not`, a reference compiled in place); one level more
throws a `SchemaCompileError` whose `code` is `JK0017`, naming the first subschema past
the bound (`#/properties/a/…` in the schema compiled), where a host stack half the default size still compiles and validates every
level. A reference resolved on first use builds its target when a call first reaches it,
so that call is the one refused. The `maxSchemaDepth` option moves the bound (`new
JarenValidator({ maxSchemaDepth: 1000 })`); a value that is not a positive safe integer
is refused `JK0002`. Data nested inside a schema (`const`, `enum`, `default`, `examples`,
an unknown keyword's value) is no subschema: the compile walks it at any depth, and
`const`, `enum` and `uniqueItems` compare an instance at any depth. *Upgrade: a schema
nested past the host's stack (a chain of 20,000 `properties`, `items` or `allOf` levels
under any `$schema`), or holding data nested that deep, threw an uncoded `RangeError`
while it compiled, and a deep instance under `uniqueItems` while it validated; a schema
nested between 128 levels and the host's stack limit used to compile, and compiles again
with `maxSchemaDepth` raised.*

An uncompilable reference in the `data` keyword (`{ "data": { "minimum": "abc" } }`) is
refused when the schema is compiled, as it is for `$data`. *Upgrade: the keyword compiled
and never asserted, so a document that should have failed passed.*

The default (first-failure) validator and the collecting one answer alike for a
one-keyword item schema. *Upgrade: in the default mode `items`/`prefixItems`
with an array-form `type` (`{ "type": ["string"] }`) accepted any item, a
`required` item schema counted inherited names such as `toString` as present,
and a `$data` `required` there asserted nothing; an item schema whose only
keyword is a `type` word the validator does not know, such as
`{ "items": { "type": "strin" } }`, used to accept every item and is now
refused when the schema is compiled, like the same schema in the collecting
mode.* A one-keyword `required` item schema counts own members only, as
`required` does everywhere ([Values JSON cannot carry](#values-json-cannot-carry)):
`{ "items": { "required": ["a"] } }` refuses
`[Object.create({ a: 1 })]` in both modes. *Upgrade: in the default mode it
counted a member inherited from a custom prototype as present, and only the
names every object inherits (`toString`, `constructor`, ...) had to be own
members.* A member named `constructor`
is data wherever it appears, so a `$defs` entry of that name is usable and a
missing `$ref` target beside a `constructor` property is refused at compile
time like any other.

The default validator asserts `required` beside a `properties` that names no
member, as the collecting one does. *Upgrade: in the default mode
`{ "properties": {}, "required": ["a"] }` accepted `{}`.* In the default mode
a tuple of boolean and single-type positions reads no element past its
positions and none after its first failing one. *Upgrade: every element was
read, so an element there that is a throwing getter made the validation
throw; it answers now (`{ "prefixItems": [{ "type": "boolean" }] }` accepts
`[true, <a throwing getter>]`).*

**A keyword value of the wrong shape is refused at compile.** Each keyword the
validator reads takes the shape its draft's meta-schema gives it — a type name
or a non-empty list of them, an array for `enum`, member names for `required`,
an object of schemas for `properties`, a non-empty list of schemas for `anyOf`
and `oneOf`, a non-negative integer for `minLength`, a number for `minimum`, a
number greater than 0 for `multipleOf`, a boolean for `uniqueItems`, a regular
expression for `pattern`, a string for `$ref` — and a value of another shape is
refused `JK0013` (`JK0014` for a pattern that does not compile), naming the
keyword, the shape and the place, the member or item of it that is wrong
included (`#/properties/a`, `#/type/1`). A number written as a string
(`"3"`), a `$data` reference, a boolean `exclusiveMinimum` beside `minimum`, a
`RegExp` pattern and `required: true` keep their readings; annotations,
identifiers, `$defs`, `format` (under `unknownFormats: 'error'` a value that
names no format is `JK0015`), the content keywords, the extension keywords and
a keyword the place does not read are not checked. An empty `enum` admits no
value. *Upgrade: such a value compiled and answered as if the keyword were
absent — `{ "required": "a" }` required nothing, `{ "type": 1 }` and
`{ "anyOf": [] }` accepted every value, `{ "required": ["a", 1] }` accepted no
object — or crashed the compile with an uncoded `Error`, `TypeError` or
`SyntaxError` (an unknown type name, `{ "items": [5] }`, `{ "pattern": "[" }`);
and `{ "enum": [] }` accepted every value.*

**Collected errors are exhaustive across independent keywords.** Every
keyword that can fail independently reports its own fault, rather than the
first failure hiding the rest: keyword groups on one node (`enum` beside
`minLength`), `minProperties` beside `required`, a numeric bound beside
`multipleOf`, `minItems` beside `uniqueItems` and beside failing items, every
`allOf` branch, independent applicator groups, and every absent `required`
property. Boolean mode still stops at the first failure — that is the whole
point of it — so the two modes deliberately differ in how much work they do:

```javascript
const contract = {
  type: 'object',
  properties: { slug: { type: 'string', minLength: 3, pattern: '^[a-z]+$' } },
  required: ['name', 'slug'],
};

collecting.compile(contract)({ slug: '!' }).errors;
// required at '', minLength at '/slug', pattern at '/slug'  — three issues
```

**A speculative applicator never reports.** An `anyOf`/`oneOf` branch that was
not the one that matched, the subschema of a `not`, an `if` condition, and a
`contains` candidate that is not the match are all probes — the document was
never required to satisfy them, so their failures are rolled back rather than
handed to your caller. What survives is what genuinely explains the failure:
if *no* `anyOf` branch matched, every branch's errors are kept, because then
they are the reason.

```javascript
collecting.compile({
  type: 'string', minLength: 5,
  anyOf: [{ type: 'number' }, { type: 'string' }],
})('x').errors;
// [minLength]  — not a type error from the number branch that was never required
```

A `required` error points at the **owning object**, not at the absent member
(there is no location for something that is not there); the missing name is in
`params.missingProperty`, which is what an adapter appends to build a
Zod-style path.

### Values JSON cannot carry

A JavaScript host can hand the validator values no JSON text holds; the table
says how each is read. `type` reads a value one way wherever it stands — alone,
beside another keyword, in a list of names, with `nullable`, for an item, for
a member, behind `$ref`, inside a combinator — and each keyword reads it as
its row says, alike when validation stops at the first failure and when
errors are collected. The array keywords apply to exactly the values
`type: 'array'` takes and the object keywords to exactly those
`type: 'object'` takes. (`undefined` is not in the table: the array keywords
above say how an element holding it is read.)

| Value | `type` | The keywords |
|---|---|---|
| `NaN` | no type: neither `number` nor `integer`. *Upgrade: `type: 'number'` with anything beside it (another keyword, a list of names, `nullable`, a `description`) accepted `NaN`; `{ "type": "number", "maxLength": 5 }` and `{ "type": ["number", "string"] }` refuse it now, as `{ "type": "number" }` did.* | the bounds and `multipleOf` refuse it: no comparison with `NaN` holds. `const` and `enum` never hold it, a list with `NaN` in it included, and `uniqueItems` reads two as two items: `NaN` equals no value. *Upgrade: `{ "enum": [NaN] }`, and an `enum` list a `$data` or `data` reference resolves to, accepted `NaN` where `{ "const": NaN }` refused it; each refuses it now.* |
| `Infinity`, `-Infinity` | `number`, not `integer` | the bounds compare them; `multipleOf` refuses them |
| `-0` | `number` and `integer` | read as `0` |
| a `bigint` | `bigint`; neither `number` nor `integer` | the bounds and `multipleOf` compare it |
| an Array subclass instance, a Proxy of an array, an array of another realm (an iframe, `node:vm`), an array with an own `constructor` member | `array`, as every value `Array.isArray` takes; not `object` | the array keywords apply; the object keywords, `required` included, do not. *Upgrade: with a keyword beside it, `type` and the keyword groups read the instance's `constructor` member: an Array subclass instance or an array of another realm was an `object` and no `array`, so `{ "type": "array", "maxItems": 5 }` refused `Sub.from([1])`, `{ "items": { "type": "string" } }` and `{ "uniqueItems": true }` skipped it, `{ "additionalProperties": false }` refused it for its indexes, and `{ "properties": { "a": {} }, "required": ["a"] }` refused it in the default mode and accepted it collecting errors; the first accepts it now, the next two read its elements and the last two accept it.* |
| `{ constructor: Array }`, an object whose prototype is an array (`Object.create([])`) | `object`; not `array` | the object keywords apply and no array keyword does, so its `length` is never read. *Upgrade: with a keyword beside it such an object was an `array` and no `object`: `{ "type": "object", "maxProperties": 5 }` refused `{ constructor: Array }` where `{ "type": "object" }` accepted it, and `{ "required": ["a"], "title": "t" }` accepted it where `{ "required": ["a"] }` refused it; each pair answers as its second schema now. The array keywords walked such an object up to its own `length`, so `{ "maxItems": 1 }` refused `Object.setPrototypeOf({ length: 3 }, [])` and an `items` schema over a `length` of `2 ** 53` did not return; both accept such an object now.* |
| a `Map`, a `Set`, a `Date`, a `RegExp`, a wrapper object (`new Number(1)`, `new String('a')`), a typed array, `arguments`, a class instance, a null-prototype object | `object`; a wrapper is no `number`, `string` or `boolean` and a typed array no `array` | the object keywords read its own members |
| a symbol | no type | `const` and `enum` hold it as that symbol alone, and `uniqueItems` reads two symbols as two items. *Upgrade: `{ "const": Symbol('a') }` accepted every symbol where `{ "enum": [Symbol('a')] }` accepted that one alone, and the `$data` form of `uniqueItems` read two symbols as one item, repeated.* |
| a function | no type | `const`, `enum` and `uniqueItems` take it as equal to a function of the same text (`toString()`) and to no object. *Upgrade: `enum` and the `$data` and `data` forms of `const` and `enum` held a function as itself alone where `const` held every function of its text; an object whose prototype is `Function.prototype` equalled every function as the constant and none as the instance.* |
| a wrapper object beside a primitive, or beside another (`new String('a')`, `new Number(1)`, `Object(1n)`) | | to `const`, `enum` and `uniqueItems` a wrapper never equals a primitive, as it is an `object` to `type`, and two wrappers of one class are equal exactly when their primitives and their own enumerable members are (two `new Number(NaN)` are not). *Upgrade: `{ "const": new String('ab') }` accepted `'ab'` and `{ "const": 'ab' }` refused `new String('ab')`; two `Number` wrappers, or two `Boolean` wrappers, were equal whatever they wrap; the `$data` form of `uniqueItems` read `[new String('a'), 'a']` as repeated and `['a', new String('a')]` as unique. Each of these is unequal, or unique, now.* |
| two values of one class that keeps state outside its members: a `Date`, a `RegExp`, a `Map`, a `Set`, a typed array, an `ArrayBuffer`, a `DataView`, an error, an instance of a subclass of one | | `const`, `enum` and `uniqueItems` compare them by that state — the instant, the source and flags, the entries (keys by identity), the members (by identity), the elements, the bytes, an error's `name`, `message`, `cause` and `errors` — and, a typed array excepted, by their own enumerable members; an array that is no plain one (an Array subclass instance, an array of another realm) by its length and its members. *Upgrade: two `ArrayBuffer`s, two `DataView`s, two errors of one class, two instances of one subclass of `Map`, `Set` or `Date`, and two such values of another realm (an iframe, `node:vm`) were equal whatever they hold, as were two `Date`s, `RegExp`s, `Map`s or `Set`s of one state whose own members differ, and two Array subclass instances of two lengths holding no element; `{ "uniqueItems": true }` read `[new Error('a'), new Error('b')]` as repeated and reads it as unique now.* |
| two objects of one class without such state: a class instance, a null-prototype object, a Proxy | | equal to `const`, `enum` and `uniqueItems` when their prototypes name one constructor and their own enumerable members are equal; a non-enumerable or symbol-keyed member, a private field and what a Proxy wraps are not read, so two that differ only there are equal. *Upgrade: an object equalled one that lists another member and holds the first's non-enumerable, in one order only: `{ "const": { "a": 1 } }` accepted `Object.defineProperty({ b: 2 }, 'a', { value: 1 })` and that object as the constant refused `{ a: 1 }`; both refuse now. A Proxy of a `Map` or a `Date` beside the real one made the check throw a `TypeError`; it answers that the two differ.* |
| an own non-enumerable member | | present, as an enumerable one is, to `required`, to the names `dependentRequired` and a `dependencies` list require, and as the member that triggers `dependentRequired`, `dependentSchemas` and `dependencies`. `minProperties` and `maxProperties` count the members `Object.keys` lists, and `additionalProperties`, `patternProperties`, `propertyNames` and `unevaluatedProperties` read those members only. `properties` reads it where its schema holds no other object keyword than a `required` list and `unevaluatedProperties`, and reads the listed members only beside `additionalProperties`, `patternProperties`, `propertyNames`, `minProperties`, `maxProperties` or a dependency keyword, in both modes alike. *Upgrade: `required` beside `minProperties` or `maxProperties`, the names `dependentRequired` and a `dependencies` list require, and the trigger of the three dependency keywords read such a member as absent: `{ "required": ["a"], "maxProperties": 5 }` refused `Object.defineProperty({}, 'a', { value: 1 })` and accepts it now, and `{ "dependencies": { "a": ["b"] } }` accepted it and refuses it now. Collecting errors, `{ "properties": { "a": false } }` accepted that object where the default mode refused it; both refuse it now.* |
| an inherited member | | absent: `required`, the dependency keywords and `properties` read own members only |
| an instance that changes while it is validated (a getter that deletes another member, or throws) | | read in an unspecified order; the two modes may answer differently. Stopping at the first failure, a `required` name `properties` also declares is tested once, where its member is read, so the members read before it are read even where that name is missing: their getters run, and one that throws answers in place of the `false` the missing name answers. Beside `additionalProperties` that walk reads the members still there when it reaches them, so a member a getter deletes before then is not read. |

### String lengths count graphemes by default

`lengthUnit` decides what `minLength`/`maxLength` count, and it defaults to
**`'grapheme'`**: user-perceived characters, the unit a person typing into a
form counts. `'codepoint'` counts Unicode code points and `'utf16'` counts
UTF-16 code units (JavaScript's `str.length`). The older boolean
`useGrapheme` still works as an alias: `true` is `'grapheme'`, `false` is
`'utf16'`; when both are given, `lengthUnit` wins. Any other value is a
`TypeError` when a schema compiles.

```javascript
const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}'; // 1 cluster, 5 code points, 8 code units
const schema = { type: 'string', maxLength: 4 };

new JarenValidator().compile(schema)(family);                            // => true   (1 grapheme)
new JarenValidator({ lengthUnit: 'codepoint' }).compile(schema)(family); // => false  (5 code points)
new JarenValidator({ lengthUnit: 'utf16' }).compile(schema)(family);     // => false  (8 code units)
```

**Matching a database or another validator.** JSON Schema defines a
string's length as its number of characters in the sense of RFC 8259, that
is code points; SQLite's `length()` and PostgreSQL's `char_length()` (and a
`varchar(n)` bound) count code points too. A host whose `maxLength`
mirrors a column's bound or a `CHECK (length(x) <= n)` should set
`lengthUnit: 'codepoint'`, or a string of combining marks or an emoji
sequence passes the validator and is refused by the database (or the other
way round for flags and emoji under `'utf16'`); pass that validator to the
client as `validator`. A lone surrogate counts one code point, as both
databases count the U+FFFD they store it as.

**If you are migrating from another validator, choose the unit it counts:**
`'codepoint'` for a spec-faithful validator (Ajv by default; Zod 4.6's
`.min()`/`.max()`), `'utf16'` for one that counts code units (Ajv with
`unicode: false`). Otherwise strings containing emoji, combining
marks, flags or astral-plane characters silently change validity at the
boundaries.

The default stays `'grapheme'` although the specification and the databases
count code points: it is the length a reader sees, it is the existing
default, and changing it would silently change which
strings every existing schema accepts. Grapheme mode is not expensive —
ASCII takes a `str.length` fast path (a CR LF pair counted as the one
cluster it is) and most Unicode takes a code-point count; only
cluster-forming strings reach `Intl.Segmenter` — so the choice is about
which answer is right for the data, not speed. Upgrade note: CR LF counts as
one grapheme in the default mode, so a browser textarea value with line
breaks is one character shorter per break than it was read before
(`'a\r\nb'` has length 3, not 4, against `maxLength: 3`); `'codepoint'` and
`'utf16'` count both characters.

### `format` and content assertion follow the draft

Both are annotation-only in the drafts that say so, and both take an explicit
override:

- **`format`** asserts through draft 2019-09 and is annotation-only from
  draft 2020-12 on, per spec. It also turns on automatically when the
  schema's meta-schema declares the `format-assertion` vocabulary.
- **`contentEncoding`/`contentMediaType`** assert through draft-07 and are
  annotation-only from 2019-09 on.

```javascript
const schema = { $schema: 'https://json-schema.org/draft/2020-12/schema',
                 type: 'string', format: 'email' };

new JarenValidator().addFormats(formats.stringFormats)
  .compile(schema)('nope');                       // => true  (annotation only)

new JarenValidator({ formatAssertion: true }).addFormats(formats.stringFormats)
  .compile(schema)('nope');                       // => false (asserted)
```

### Formats are never registered implicitly — and an unregistered one is an error

`@jarenjs/validate` does not depend on `@jarenjs/formats`, so a fresh
validator has an **empty format registry**. Registering the groups you use is
the whole setup:

```javascript
import * as formats from '@jarenjs/formats';

const jaren = new JarenValidator()
  .addFormats(formats.stringFormats)     // email, uri, uuid, hostname, iban, ...
  .addFormats(formats.dateTimeFormats)   // date-time, date, time, duration
  .addFormats(formats.numberFormats)     // int32, int64, float, double, ...
  .addFormats(formats.jsonFormats)       // json-pointer, json-path, regex, ...
  .addFormats(formats.geoFormats);       // geohash, lat-long, ...
```

**An unregistered format name asserts nothing, and by default says nothing** —
that is the specification's rule ("implementations MUST NOT fail validation or
cease processing due to an unknown format attribute"), and it is the default
because a library has to be able to compile a schema it did not write. The
cost is a real trap: a `format: 'date-time'` you believed was checking
timestamps, checking nothing, and looking exactly like one that works.

**`unknownFormats: 'error'` turns that into a compile-time refusal**
(`JK0015`, located at the keyword). Set it for schemas you own:

```javascript
new JarenValidator({ unknownFormats: 'error' })
  .compile({ type: 'string', format: 'date-time' });
// => SchemaCompileError: JK0015: Unknown format 'date-time': no compiler is
//    registered for it, so this schema would accept every value for that
//    keyword. Register one (addFormats(dateTimeFormats) …), or pass
//    { unknownFormats: 'ignore' } … at #/format
```

A `format` value that is no name at all (`format: 5`, `null`, an object that
is not a `$data` reference) names no registered format either, and is refused
the same way; a `$data` reference is resolved when the instance is validated.
A name only the object prototype holds (`toString`, `constructor`) is no
registered format until `addFormat` registers one under it: unknown under
either setting. *Upgrade: under `'error'` the refusal was an uncoded `Error`
with no `docPath`, a non-string `format` compiled and accepted every value,
a prototype name crashed the compile with an uncoded `Error` under either
setting, and `addFormat` under such a name registered nothing.*

Instance validation is untouched either way — **no data is ever invalidated by
an unknown format**, so `'error'` stays inside the specification's letter: it
reports to the schema's *author*, at compile time, where a missing
registration is a fact about the setup rather than about the data. The
official suite's `optional/format/unknown.json` (unknown format, assertion
forced on, everything must validate) passes on the default and is the one
thing `'error'` would fail, which is why it is opt-in.

This repository sets `'error'` for every schema it ships, and a gate
(`test/validate/our-schema-formats.test.js`) fails if any of them names a
format `@jarenjs/formats` does not implement. It is worth copying: the
published `jaren-query` grammar declared `format: "json-path"` from the day it
was written, nothing that compiled it registered `jsonFormats`, and so no path
string was ever checked by that keyword. Nothing failed. That is the shape of
this bug.

Where **not** to reach for `'error'`: a schema a user hands you. Refusing to
compile a stranger's valid schema over a format you happen not to implement is
your problem presented as theirs — this repo keeps the default for the
validator playground's input and for project files in the studio, and uses
`'error'` only for its own grammars. A portable schema may put a `pattern` beside an annotation-only `format` to enforce its lexical constraint without requiring a format registry.

Two things `'error'` deliberately leaves alone. It does not fire where
`format` is annotation-only anyway (draft 2020-12 without the format-assertion
vocabulary) — nothing is lost there, so there is nothing to report. And
**meta-schemas** are exempt: every JSON Schema meta-schema declares
`format: "uri-reference"` on `$id`, and nobody registers formats in order to
check that a *schema* is well-formed, so `addMetaSchema` compiles with
`unknownFormats: 'ignore'` regardless.

Registering a format with something that is **not a compiler** throws under
either setting, because that mistake is never intentional:

```javascript
new JarenValidator().addFormats(formats.formatTesters)   // testers, not compilers
  .compile({ type: 'string', format: 'email' });
// => Error: Format 'email' failed to compile: … Register the format COMPILERS
//    (stringFormats, dateTimeFormats, …) rather than the raw testers.
```

`formatTesters` and `stringFormats` are both objects full of functions, so the
mistake registers cleanly and then checks nothing. Only the **compilers** take
`(schemaObj, jsonSchema)` and return the per-value validator.

Registration never overwrites an existing name, so register your own
overrides *before* a bundled group if you want them to win.

### Recipe: migrating from Zod

Zod 4.6 counts code points in `.min()`/`.max()` (for a release that counts
UTF-16 code units, take `lengthUnit: 'utf16'`; check yours on an emoji at the
boundary), always reports every issue, and always asserts formats. This
factory reproduces those three answers:

```javascript
import { JarenValidator } from '@jarenjs/validate';
import * as formats from '@jarenjs/formats';

export const jaren = new JarenValidator({
  collectErrors: true,     // { valid, errors } instead of a boolean
  lengthUnit: 'codepoint', // code points, like Zod 4.6's .min()/.max()
  formatAssertion: true,   // assert format even under draft 2020-12
  contentValidation: true, // assert contentEncoding/contentMediaType
})
  .addFormats(formats.stringFormats)
  .addFormats(formats.dateTimeFormats);
```

What this recipe does **not** give you is Zod's output normalization: a
compiled validator is a pure predicate and never modifies its input. That
boundary does not move — but the normalization itself ships beside it, as a
separately compiled pass. See [Normalization](#normalization) below.

## Loading referenced schemas

`compile` resolves a `$ref` only to a document the validator already holds.
When the documents live elsewhere — on a schema registry, in a database, in
files a tool call names — `compileAsync` from `@jarenjs/validate/load` loads
them first. It walks the schema for the documents its `$ref` and
`$dynamicRef` targets live in, asks the host's `loadSchema(uri)` for each one
the validator does not hold, registers it with `addSchema`, walks what it
loaded the same way, and then compiles with `compile` — so the validator it
returns is the one `compile` returns over the same documents added
beforehand:

```javascript
import { JarenValidator } from '@jarenjs/validate';
import { compileAsync } from '@jarenjs/validate/load';

// The host's documents, by URI (an HTTP fetch or a database read works the same).
const documents = {
  'https://schemas.example.com/person.json': {
    type: 'object',
    properties: {
      name: { $ref: 'name.json' },
      friends: { type: 'array', items: { $ref: '#' } },
    },
    required: ['name'],
  },
  'https://schemas.example.com/name.json': { type: 'string', minLength: 1 },
};

const validator = new JarenValidator();
const validate = await compileAsync(validator,
  { $ref: 'https://schemas.example.com/person.json' },
  { loadSchema: async (uri) => documents[uri] });

validate({ name: 'Ada', friends: [{ name: 'Alan' }] }); // true
validate({ name: 'Ada', friends: [{ name: '' }] });     // false: name.json needs one character
validator.getSchema('https://schemas.example.com/name.json') === documents['https://schemas.example.com/name.json']; // true: it stays added
```

- **What it loads.** The document a reference names: `loadSchema` is called
  with an absolute URI without its fragment (`name.json#/$defs/x` loads
  `name.json`), resolved against the `$id` the reference sits under — in a
  loaded document, against the URI it was loaded from. A schema without an
  `$id` sits under the validator's base, `https://github.com/jklarenbeek/jarenjs`
  unless the host names another, so its `{ "$ref": "name.json" }` asks for
  `https://github.com/jklarenbeek/name.json`: give the schema an `$id`, or
  the validator a base, to name what its relative references resolve
  against (`new JarenValidator({ traverse: new TraverseOptions('https://schemas.example.com/root.json') })`
  asks for `https://schemas.example.com/name.json`). A load refusal for a
  URI under the default base says so and names both repairs. Also the meta-schema
  a schema's `$schema` names, unless that is a json-schema.org dialect (the
  validator implements those itself), because `compile` reads its
  `$vocabulary` — one whose URI names no draft is loaded before the schema's
  own references, since the schema is read by that meta-schema's draft
  (*Upgrade: it was asked for after them, and the references were read as
  draft-07 reads them, so a `$ref` beside an `$id` made the loader ask for
  the target draft-07 names*); and
  what a schema the validator already held references and
  nothing holds, since `compile` resolves those too. A schema whose
  references the validator all holds loads nothing.
- **Once each.** A document is loaded at most once per validator: several
  references to it, in one call or in calls running at the same time, wait
  on the same load. A loaded document stays added, so a later compile finds
  it held. A load that failed is not remembered; the next call asks again.
  A cycle of references between documents ends, since a document already
  reached is not walked again.
- **Whichever load settles first.** The documents found together are loaded
  together, and registered and walked in the order they were found once
  all of them settled, so what a call loads and answers never depends on
  the loader's timing: a reference into a resource another loaded document
  embeds is held, and a load that failed is no refusal when a document
  loaded beside it or after it embeds what it was asked for. `maxLoads`
  counts the loads the call itself asks its loader for, not one it waits
  on for another call. *Upgrade: such a call used to refuse `JK0004` or
  `JK0006`, or compile, depending on which load settled first.*
- **What `loadSchema` returns.** The parsed document — an object or a
  boolean — or a promise of it. Its JSON text is not a schema: parse it
  first.
- **Refusals.** A loader that throws or rejects refuses with `JK0004` (its
  error kept as `cause`), something that is not a schema with `JK0005`, a
  call that needs more than `maxLoads` documents (default 100) with
  `JK0006`, and an argument `compileAsync` does not take with `JK0007`.
  Each load refusal names the URI and, as `docPath`, the reference that
  needed it ([ERROR-MESSAGES §9](docs/ERROR-MESSAGES.md#9-coded-refusals)).
  A loaded document is registered as `addSchema` registers it: it is not
  validated against a meta-schema.

`compileAsync` lives behind its own subpath, so a validator that never loads
a schema ships none of its code.

## Standard output formats

The `outputFormat` option makes a compiled validator return one of the
output formats JSON Schema publishes, instead of a boolean or
`{ valid, errors }`. The formats are exported by `@jarenjs/validate/output`,
and the option takes one of them: a validator that is given none never
loads that module, so an application that does not use them ships none of
their code. Apart from `flag`, each one locates every failure (and, for a
passing instance, every annotation) twice: along the evaluation, through
every `$ref`, and at the absolute location of the schema that holds it.

| `outputFormat` | Specification | Shape |
|---|---|---|
| `flagOutput` | both | `{ valid }`, from the boolean validator |
| `basicOutput` | JSON Schema 2020-12 Core §12 | the units that carry an `error` or an `annotation`, and the branch units of a failure, flat |
| `detailedOutput` | JSON Schema 2020-12 Core §12 | those units nested by the schema, condensed |
| `verboseOutput` | JSON Schema 2020-12 Core §12 | every keyword the validator evaluates in every applied subschema, nested |
| `listOutput` | the output specification that followed 2020-12 | the units that carry `errors` or `annotations`, flat under `details` |
| `hierarchicalOutput` | the output specification that followed 2020-12 | every applied subschema, nested under `details` |

The two specifications name their units differently, and each format uses
its own specification's names. The 2020-12 formats have one unit per keyword:
`keywordLocation` (the path through `$ref` hops), `absoluteKeywordLocation`
(the keyword's absolute URI, present once the evaluation passed a reference),
`instanceLocation`, and a singular `error` or `annotation`, with nested
results under `errors` or `annotations`. `list` and `hierarchical` have one
unit per subschema: `evaluationPath`, `schemaLocation` (the subschema's
absolute URI with a JSON Pointer fragment, never an anchor name),
`instanceLocation`, `errors` and `annotations` as objects keyed by keyword,
and nested results under `details`. The value is checked when a schema
compiles: anything but a format of `@jarenjs/validate/output` (a format's
name as a string included) is refused `JK0003`, naming the subpath (a
misspelled option name is ignored, like any unknown option).

A schema, an instance:

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://example.com/order",
  "type": "object",
  "properties": {
    "id": { "type": "string" },
    "lines": { "type": "array", "items": { "$ref": "#/$defs/line" } }
  },
  "required": ["id"],
  "$defs": {
    "line": {
      "type": "object",
      "properties": { "qty": { "type": "integer", "minimum": 1 } },
      "required": ["sku"]
    }
  }
}
```

```json
{ "lines": [{ "sku": "a", "qty": 0 }, { "qty": 2 }] }
```

```javascript
import { JarenValidator } from '@jarenjs/validate';
import { listOutput } from '@jarenjs/validate/output';

// orderSchema and order are the two documents above
const validate = new JarenValidator({ outputFormat: listOutput }).compile(orderSchema);
validate(order);
```

returns:

```json
{
  "valid": false,
  "details": [
    {
      "valid": false,
      "evaluationPath": "",
      "schemaLocation": "https://example.com/order#",
      "instanceLocation": "",
      "errors": { "required": "must have required property 'id'" },
      "droppedAnnotations": { "properties": ["lines"] }
    },
    {
      "valid": false,
      "evaluationPath": "/properties/lines/items/$ref/properties/qty",
      "schemaLocation": "https://example.com/order#/$defs/line/properties/qty",
      "instanceLocation": "/lines/0/qty",
      "errors": { "minimum": "must be >= 1" }
    },
    {
      "valid": false,
      "evaluationPath": "/properties/lines/items/$ref",
      "schemaLocation": "https://example.com/order#/$defs/line",
      "instanceLocation": "/lines/1",
      "errors": { "required": "must have required property 'sku'" },
      "droppedAnnotations": { "properties": ["qty"] }
    }
  ]
}
```

and with `outputFormat: basicOutput`:

```json
{
  "valid": false,
  "errors": [
    {
      "valid": false,
      "keywordLocation": "",
      "instanceLocation": "",
      "error": "A subschema had errors."
    },
    {
      "valid": false,
      "keywordLocation": "/properties/lines/items",
      "instanceLocation": "/lines",
      "error": "A subschema had errors."
    },
    {
      "valid": false,
      "keywordLocation": "/properties/lines/items/$ref/properties/qty/minimum",
      "absoluteKeywordLocation": "https://example.com/order#/$defs/line/properties/qty/minimum",
      "instanceLocation": "/lines/0/qty",
      "error": "must be >= 1"
    },
    {
      "valid": false,
      "keywordLocation": "/properties/lines/items/$ref/required",
      "absoluteKeywordLocation": "https://example.com/order#/$defs/line/required",
      "instanceLocation": "/lines/1",
      "error": "must have required property 'sku'"
    },
    {
      "valid": false,
      "keywordLocation": "/required",
      "instanceLocation": "",
      "error": "must have required property 'id'"
    }
  ]
}
```

What the units say:

- **Annotations survive only where the specification keeps them**: on a unit
  that passed, inside units that all passed. A failed unit carries the
  annotations its own keywords produced as `droppedAnnotations` (`list` and
  `hierarchical`); a passing unit inside a failed one carries none. The
  annotations are the keywords' values (`title`, `description`, `default`,
  `deprecated`, `readOnly`, `writeOnly`, `examples`, `format`, and the
  `content*` keywords on a string), the member names `properties`,
  `patternProperties`, `additionalProperties` and `unevaluatedProperties`
  applied to, the indexes `contains` matched, and the largest index or `true`
  of `prefixItems`, `items`, `additionalItems` and `unevaluatedItems`.
  The instance is an object or an array by the validator's own tests, so a
  null-prototype object, a class instance, an `Array` subclass and an array
  of another realm are annotated as their keywords applied to them. *Upgrade:
  the annotations read the instance's `constructor`, so these four got none,
  and an object whose `constructor` member was `Array` got the item
  keywords' annotations.* Unknown keywords are not reported as annotations, nor a keyword of a later
  draft (`readOnly`, `writeOnly`, `contentEncoding` and `contentMediaType`
  before draft-07, `deprecated` and `contentSchema` before 2019-09). Before
  2019-09 a `$ref` makes its siblings inert, so no format reports them.
  *Upgrade: such siblings were reported as annotations and, in `verbose`,
  as passing keywords.*
- **Every failure is explained once.** An applicator whose subschemas
  failed (`allOf`, `properties`, `items`, `$ref`, ...) reports nothing of its
  own; the failed subschemas do. An applicator that fails by itself reports
  its message: `not`, `oneOf` matching twice, an `anyOf` or `contains` that
  matched nothing (beside the failed probes), and a boolean `false`
  subschema, such as `additionalProperties: false`: in `list` and
  `hierarchical` that subschema is a unit of its own at the member or element
  it refused, as `properties: { "x": false }` is (`evaluationPath`
  `/additionalProperties`, `/prefixItems/1`, `/additionalItems`;
  `instanceLocation` `/x`), its message keyed by `""`, and the 2020-12 formats
  put the error at that member or element. *Upgrade: `additionalProperties`,
  `unevaluatedProperties`, `items`, `additionalItems`, `unevaluatedItems` and a
  `prefixItems` position holding `false` reported their message in the unit
  holding the keyword, keyed by the keyword, and the 2020-12 formats put the
  failure of all but `additionalProperties` at the object or array.* `basic` also lists, as the 2020-12 example does, each failed unit
  of the condensed hierarchy that holds two or more failed units, with the
  error "A subschema had errors." (the `subschema` message; `''` under
  `messages: false`). Two errors of one keyword in one unit (two missing `required`
  members) are one entry in `list` and `hierarchical`, the messages joined
  by `; `, and two units in the 2020-12 formats.
- **The flat and condensed forms keep what decides the answer**: a passing
  subschema inside a failing one, a failed `anyOf` branch beside one that
  passed, and an `if` condition that failed are left out of `basic`,
  `detailed` and `list`. `hierarchical` keeps every applied subschema, and
  `verbose` every keyword the validator evaluates in every applied
  subschema (a `true` subschema has none, so it adds no unit there). An
  unknown keyword (`x-ui`) is not evaluated, nor a keyword of a later draft
  than the one the document declares (`prefixItems` before 2020-12;
  `dependentRequired`, `dependentSchemas`, `minContains`, `maxContains` and
  `unevaluated*` before 2019-09; the later annotations above), nor
  `propertyDependencies` while its option is off; a document that declares
  no draft has every keyword the validator asserts. *Upgrade: `verbose`
  used to list such keywords as passing units.*
- **Messages and `errorMessage` are the collected errors' own**: the
  English messages render them, an `errorMessage` replaces them, and
  `messages: false` leaves them `''`. `localizeErrors` renders them again
  in any catalog, after the fact (below).

`outputFormat` takes precedence over `collectErrors`. `flagOutput` runs the
boolean validator, which stops at the first failure; the other five record a
unit per applied subschema and evaluate every `anyOf` branch (each passing
branch has annotations to report), so they cost about an order of magnitude
more than the `collectErrors` output. Where the schemas hold no
`unevaluated*` and no dynamic-scope keyword, a definition that several
branches enter on the same member through a reference is walked once and
its units recorded once; `basic`, `detailed` and `list` write only the branches that
decide the answer, while `verbose` and `hierarchical` write that
definition's units under every branch that entered it, so their size grows
with the branches tried: on a large schema of nested alternatives, valid
documents included, they can exhaust the heap where `basic` answers. A broken document's `basic`, `detailed` and `list`
still write each failing path, as their specification's shape does: an
error the definition raised stands under every branch that reached it. The boolean default and
`collectErrors` are unchanged.

`distinctBasicOutput`, `distinctDetailedOutput` and `distinctListOutput`
(from the same subpath) write each distinct error once instead: a failed
unit with the same absolute schema location, instance location and text
as one written before it, raised from errors of the same keywords and
params, is left out, so each error stands at the first path that reached
it. Two errors whose texts are the same but whose params differ (two
property names a `propertyNames` refuses, two `required` members under
`messages: false`) stay two, as `collectErrors` keeps them. `basic` and
`detailed` leave the error out before the hierarchy is condensed, so a
branch unit is listed only where two or more failed units are left under
it. A failed unit a kept reference answer gave to a path already written
is not expanded again, so the document is bounded by the recorded units,
not by the paths through them. A passing document's output is the
default format's, byte for byte: annotations are written under every path,
as the default writes them. The names stay the specifications' (`name` is
`'basic'`, `'detailed'`, `'list'`); `verbose` and `hierarchical` have no
such twin, as they write every applied subschema by definition.

```javascript
import { JarenValidator } from '@jarenjs/validate';
import { distinctBasicOutput } from '@jarenjs/validate/output';

const node = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://example.com/node',
  type: 'array',
  items: { $ref: '#/$defs/node' },
  $defs: { node: { anyOf: [
    { type: 'integer' },
    { type: 'array', items: { $ref: '#/$defs/node' } },
    { type: 'array', items: { $ref: '#/$defs/node' }, minItems: 1 },
  ] } },
};
const output = new JarenValidator({ outputFormat: distinctBasicOutput }).compile(node)([['x']]);
output.errors.map((unit) => [unit.keywordLocation, unit.instanceLocation, unit.error]);
```

returns the six errors, the inner definition's four under the first branch
that reached them (`basicOutput` writes them under the third branch too,
ten units in all; for `'x'` eight arrays deep it writes 766 where this
writes 18):

```json
[
  ["/items/$ref/anyOf", "/0", "must match a subschema in anyOf"],
  ["/items/$ref/anyOf/0/type", "/0", "must be an integer"],
  ["/items/$ref/anyOf/1/items/$ref/anyOf", "/0/0", "must match a subschema in anyOf"],
  ["/items/$ref/anyOf/1/items/$ref/anyOf/0/type", "/0/0", "must be an integer"],
  ["/items/$ref/anyOf/1/items/$ref/anyOf/1/type", "/0/0", "must be an array"],
  ["/items/$ref/anyOf/1/items/$ref/anyOf/2/type", "/0/0", "must be an array"]
]
```

Against the specifications' examples, two
answers differ: `basic` adds the `valid` its output schema requires to
every unit; and `droppedAnnotations` follows one rule (every failed unit
reports what its own keywords produced), where the example shows it on
some failed units and not others. `list` lists no branch units: its own
specification's example has none (*upgrade: `basic` used to leave out the
2020-12 example's branch units*).

### In the reader's language

`localizeErrors`, the door that renders collected errors in a locale pack,
takes the document an output format returned as well, and renders every
text in it again, in place: a 2020-12 unit's `error`, each entry of a
`list` or `hierarchical` unit's `errors`, and `basic`'s branch units, from
the pack's `subschema` entry. One validation answers several readers: each
call renders the texts from the errors they came from, and the built-in
English catalog gives the original text back. The rules are the collected
errors' own (so a `$msgid` spec's fallback text, once a catalog carried its
msgid, keeps that render where a later catalog has none, as a collected
error does): a text joined from several errors renders each part (`; `
between them, once each), an `errorMessage` without `$msgid` stays as
written, a `$msgid` renders where the catalog carries it, and an Arabic
message keeps the isolates the `ar` pack writes.
Under `messages: false` the texts are `''` until a catalog renders them.

```javascript
import { JarenValidator, compileMessageCatalog, localizeErrors } from '@jarenjs/validate';
import { listOutput } from '@jarenjs/validate/output';
import { nl } from '@jarenjs/locales';

// orderSchema and order are the two documents above
const output = new JarenValidator({ outputFormat: listOutput }).compile(orderSchema)(order);
localizeErrors(output, compileMessageCatalog(nl)); // the same document, every text in Dutch
```

returns the `list` output above, in Dutch:

```json
{
  "valid": false,
  "details": [
    {
      "valid": false,
      "evaluationPath": "",
      "schemaLocation": "https://example.com/order#",
      "instanceLocation": "",
      "errors": { "required": "moet de verplichte eigenschap 'id' bevatten" },
      "droppedAnnotations": { "properties": ["lines"] }
    },
    {
      "valid": false,
      "evaluationPath": "/properties/lines/items/$ref/properties/qty",
      "schemaLocation": "https://example.com/order#/$defs/line/properties/qty",
      "instanceLocation": "/lines/0/qty",
      "errors": { "minimum": "moet >= 1 zijn" }
    },
    {
      "valid": false,
      "evaluationPath": "/properties/lines/items/$ref",
      "schemaLocation": "https://example.com/order#/$defs/line",
      "instanceLocation": "/lines/1",
      "errors": { "required": "moet de verplichte eigenschap 'sku' bevatten" },
      "droppedAnnotations": { "properties": ["qty"] }
    }
  ]
}
```

What a text was rendered from is kept beside the document, not in it, so
the output stays exactly the JSON above: no member is added, and a unit's
keys are the specification's. The record belongs to the document the
validator returned. A `JSON.stringify` or `structuredClone` copy, a spread
of the document, and a unit passed alone carry the texts only:
`localizeErrors` leaves them as they are. Render the document, then copy it.
*Upgrade: the formats answered in English only, and `basic`'s branch units
never read a pack's `subschema` entry.*

## Normalization

Validation answers a question; it does not change your data. When you need
the *normalized output* that a parse-and-transform library returns —
materialized defaults, decoded transport values, stripped unknown members —
compile a normalizer from the same schema and run it first:

```javascript
import { compileNormalizer } from '@jarenjs/validate/normalize';

const normalize = compileNormalizer(schema, {
  useDefaults: true,       // fill absent properties from `default`, recursively
  removeAdditional: true,  // drop members the schema forbids
  coerceTypes: true,       // '9000' -> 9000 where the schema says integer
  trimStrings: true,       // '  jaren  ' -> 'jaren'
  coerceJsonText: true,    // '{"a":1}' -> { a: 1 } where the schema says object
});

const shaped = normalize(input);   // a NEW value; `input` is untouched
const result = validate(shaped);
```

Every normalization is **off by default** — each one changes what your data means,
so each is a decision you make rather than one you inherit.
`compileNormalizer(schema)` with no options is the identity. The option set
is closed, and each refusal is a `TypeError` that says what is wrong: a
member other than `useDefaults`, `removeAdditional`, `coerceTypes`,
`trimStrings`, `coerceJsonText`, `dialects`, `createValidator`, `maxSchemaDepth` and `maxReferenceDepth` names the nearest one (`coerceType` — did you mean
`coerceTypes`?), a value of the wrong type names the member and what it takes
(`coerceTypes: 'yes'`, a member set to `null`, a `removeAdditional` other
than `true`, `false` or `'all'`, a `dialects` that is no `JarenValidator`, a `createValidator` that is no
function), and options that are not a plain object —
`null` among them — are refused as such. A misspelt or mistyped switch used
to compile a normalizer with that switch off, in silence, and `null` options
used to throw a raw `TypeError` (`Cannot read properties of null`).
`maxSchemaDepth` and `maxReferenceDepth` are the validator's bounds, with its
defaults (128 and 256), and are refused as the validator refuses them: a value
that is not a positive safe integer is a `SchemaCompileError` `JK0002` when the
normalizer compiles, and `null` or absent means the default.
`dialects: validator` reads each `$schema` through the meta-schemas that
validator holds, as its compile does; without it a custom dialect reads as
draft-07 (see *How a `$schema` is read* under *Vocabularies and cross-draft references*).
A subschema a `$ref` reaches below a keyword no draft defines (an OpenAPI
document's `components/schemas`, an `x-` member) is read under the nearest
`$schema` on the way to it, as the validator reads it, so it normalizes as the
same subschema under `$defs` does; one whose dialect requires a vocabulary this
package does not implement is read as written there, and so is anything there
no `$ref` reaches (an annotation keeps its members). *Upgrade: such a target
was read under the dialect of the schema around the keyword, so under a held
dialect without the validation vocabulary `{ $schema: 2020-12, properties: { v:
{ $ref: '#/x/properties/m' } }, x: { $schema: dialect, properties: { m: { type:
'integer' } } } }` with `coerceTypes` turned `{ v: '5' }`, which the validator
accepts as sent, into `{ v: 5 }`; it now stays `{ v: '5' }`.*
`createValidator: (bounds) => new JarenValidator({ ...hostOptions, ...bounds })`
checks the defaults with a validator configured as the one you validate with
(*The validator decides each default*, below); it does not replace `dialects`,
which decides how each `$schema` is read.

### Per-field control, not just a global switch

`useDefaults`, `coerceTypes`, `trimStrings` and `coerceJsonText` each accept a **predicate**
`(schemaNode) => boolean` in place of a boolean. It runs once per node during
compilation, so it decides per field and costs nothing at runtime:

```javascript
const normalize = compileNormalizer(schema, {
  trimStrings: (node) => node['x-trim'] === true,
});
```

This matters more than it looks. A contract typically trims a handful of its
string fields and must leave the rest byte-for-byte as supplied — a timezone
name, a deliberately padded identifier, a field whose whitespace is data.
`trimStrings: true` would quietly rewrite all of them. The predicate reads
whatever you put in the schema (an `x-` annotation, a `format`, a name
pattern), which keeps the policy next to the field it governs and portable
with the schema.

### It never mutates, and it shares what it can

Ajv's `useDefaults`/`coerceTypes` write into the document you hand them.
This does not: it is a copy-on-write walk, so the input is exactly as it was
afterwards — you can normalize a frozen document, or keep the original as an
audit record, without defensive copying.

The other half of that design is identity. A subtree that needs no change is
returned by reference, and a document that needs no change at all returns the
input itself:

```javascript
normalize(alreadyClean) === alreadyClean;   // true
```

So a no-op costs nothing, and downstream memoization keyed on identity keeps
working.

### What it walks, and what it deliberately does not

Walked: `properties`, `patternProperties`, `additionalProperties`,
`items`/`prefixItems`/`additionalItems` (both tuple spellings), same-document
`$ref` including recursive ones, and `allOf` — whose branches compose, with
stripping disabled inside them because one branch cannot know what a sibling
declares.

A reference resolves as the validator resolves it: against the base URI of
the resource holding it. The document is one resource, and a subschema whose
`$id` (or the draft-04 `id`, where the validator reads it) names a URI —
relative or absolute — starts another, embedded in it. So `#`, `#/pointer` and
`#anchor` name that resource's root, a pointer from its root and one of its
own names; a blank `$ref` names it as `#` does; and a URI naming another
resource of the same document (`thing.json#/definitions/x`) is followed. A
reference to another document is not. Before 2019-09, an `$id` beside a
`$ref` the validator reads alone still names its subschema, and that `$ref`
resolves against the enclosing resource. *Upgrade: a blank `$ref` was not
followed, so nothing behind it was coerced or defaulted. A reference inside an
embedded resource resolved against the document's root, so `{ $id:
'http://example.com/root.json', definitions: { x: { type: 'integer' } },
properties: { y: { $id: 'thing', definitions: { x: { type: 'string' } },
properties: { z: { $ref: '#/definitions/x' } } } } }` with `coerceTypes`
turned `{ y: { z: '1' } }`, which the validator accepts, into `{ y: { z: 1 }
}`, which it rejects; a name declared inside an embedded resource was not
reached, and a reference naming an embedded resource by its URI was not
followed.* Defaults materialize
only on directly annotated, absent properties: an own property set to
`undefined` remains present, and a default found only behind a `$ref` does not
create an absent property. A supplied value still follows that reference.
A default holding the object that declares it is filled once: under `{
properties: { o: { $ref: '#', default: {} } } }` the filled `{}` runs through
the schema that fills `o`, and inside its own copy (through the copy's own
normalizers or a later step's, such as another `allOf` branch) that default
fills nothing more, so `{}` normalizes to `{ o: {} }`, while a supplied `{ o:
{} }` gets its own `o` (`{ o: { o: {} } }`). So for such a document a second pass
fills one level more than the first: the default's copy stays as filled, a
supplied object gets the default. The validator's checks of a default read the
copy as it is filled. *Upgrade: every call that filled such a default threw an
uncoded `RangeError`.*

The normalizer holds the validator's bounds, with its codes and its options. A subschema
it compiles more than `maxSchemaDepth` (default 128) levels below the document's root or
a reference's target is refused when it compiles (`SchemaCompileError` `JK0017`, naming
the first subschema past the bound by its pointer into the document, as the validator's
`docPath` names it: `#/properties/a/…`), while a deep subschema it never compiles (under
`$defs`, or under a keyword it does not walk) is not. A call nests the references that
close a loop at most `maxReferenceDepth` (default 256) levels deep, each weighing the
levels of schema it nests per turn, as the validator weighs them: one level more throws
a `SchemaRuntimeError` whose `code` is `JK2001` (`normalization nests more than 256
schema references at …`), so `{ properties: { a: { $ref: '#' } } }` normalizes an
instance 256 levels deep and refuses one 257 levels deep, and with `maxReferenceDepth:
512` one 512 levels deep. The defaults are fixed so the answer is the same on every
host; raising them lets the host's call stack decide again: the compile and a call still
take the host's stack per level, so past the default a deep enough schema or instance
can overflow it again, at a depth that differs from host to host. The checks of a
default run under the same bounds. A loop every call runs into
before it reads anything below the value — references and `allOf` branches coming back
to an object they started from, such as `{ allOf: [{ $ref: '#' }] }` — is refused when
it compiles (`JK0001`), naming the places on the loop as the validator names them, and,
as its `docPath`, the reference that closes the loop (`#/allOf/0/%24ref`). *Upgrade: the
normalizer's `JK0017` named that subschema by its resource's absolute URI
(`https://github.com/jklarenbeek/jarenjs#/properties/a/…`), and its `JK0001` had no `docPath`.* The
normalizer applies every `allOf` branch to every value, so it also refuses such a loop
where the validator reads another keyword first and compiles (`{ type: 'string', allOf:
[{ $ref: '#' }] }`); a loop it reaches only through a member or an item is refused
(`JK2001`) by the calls that reach it. A `default` is copied at any depth; one whose
copy runs through more than 256 levels of references is filled as written and refused
by the calls that fill it. The validator builds a reference's target when a validation
first reaches it, and refuses a target past its depth bound then; the normalizer builds
every target when it compiles, so it refuses such a document when it compiles. It builds a
chain of references one link inside the next, so a chain longer than the host's call stack
holds is refused when it compiles, by
`compileNormalizer` and `unfilledDefaults` alike: a `SchemaCompileError` `JK0017` naming
the host's stack and the object it was building, the host's `RangeError` its `cause`. It
is the host's refusal that is caught, not a length, so every chain the stack holds
compiles. *Upgrade: such a chain threw the host's uncoded `RangeError`.* *Upgrade:
a schema nested past the host's stack threw an uncoded `RangeError` while the normalizer
compiled it, and so did a call nesting references past the stack, every call of a loop
that never reads below the value, and a filled default nested past the stack; a schema
nested 129 levels up to the host's limit used to compile, an instance nested 257 levels
up to it to normalize, and a default copied through as many references to fill, and
each is now refused, and answers again with `maxSchemaDepth` or `maxReferenceDepth`
raised (`compileNormalizer(schema, { maxReferenceDepth: 2000 })`), as the validator's do.
A default deeper than 256 levels of references was filled where the validator, checking
it at its default bound, could not answer; with the bound raised its check reads it, so
one the validator refuses at its place is no longer filled.*

Tuple tail normalization starts after the declared prefix, including prefix
positions that need no changes. `prefixItems` is read where the validator
reads it: a document that declares a draft before 2020-12 treats it as an
unknown keyword (its `items` then applies to every item), and a same-document
reference target is read in the draft its place in the document declares (the
nearest `$schema` on the way to it, for an anchor the nearest one above the
place that declares it). *Upgrade: the
normalizer used to coerce and default `prefixItems` positions under every
draft, so `{ $schema: 2019-09, prefixItems: [{ type: 'integer' }], items: {
type: 'string' } }` turned `['5']`, which the validator accepts, into `[5]`,
which it rejects; and an anchor's target was read under the root's draft, so
under an undeclared root a 2020-12 target `{ $anchor: 'c', $ref: '#/$defs/S',
type: 'integer' }` left `'12'` as sent, where the validator reads its `type`
and refuses `'12'`: it is now coerced to `12`.* Same-document anchors are
collected from schema positions; anchor-looking keys in defaults, constants
and examples are data. A fragment-only `$id` (`$id: '#foo'`, the draft-07
spelling of an anchor) names its schema object as the validator names it, in
every draft, and starts no resource: the anchors below it are those of the
resource holding it;
the draft-04 `id` does the same where the validator reads it (a document that
declares no known draft), and a `$dynamicAnchor` names its object as an
`$anchor` does. A name is matched as the URI spells it, as the validator
matches it. *Upgrade: a draft-04 `id: '#foo'` named nothing here, so a
reference to it left its value as sent where the validator reads the target; a
`$ref` to a `$dynamicAnchor` was not followed; and a name was matched decoded,
so `#%61mount` reached `$anchor: 'amount'` (which the validator refuses,
`JK0009`) while neither `#a%20b` nor `#a b` reached `$anchor: 'a%20b'`
(which it does).*
From 2019-09 on the drafts' meta-schemas forbid a fragment in `$id`; such an
`$id` is read leniently as that name rather than refused, since every
reference to it answers as the name it spells (`validateSchema` against the
draft's meta-schema reports it). *Upgrade: a reference to such a name was not followed (nothing behind it was
coerced or defaulted), `@jarenjs/emit` typed it `unknown` and
`deriveStrictProfile` refused it `JK0104` ("resolves to no schema").*

A `$ref`'s siblings are read where the validator reads them. Before draft
2019-09, and in a document that declares no draft (read as draft-07, as
`compile` reads it), a schema object holding a `$ref` is its target alone:
nothing beside the `$ref` normalizes — no sibling `type` coerces or decodes
JSON text, no sibling `properties`, `items`, `allOf` or `additionalProperties`
runs, and a `default` beside it is not materialized, at a property or at the
root. From 2019-09 on, or where a place declares such a draft itself, the
siblings apply with the target as before. `trimStrings` is a switch, not a
keyword, so it still trims at the `$ref`'s node. *Upgrade: the normalizer read
those siblings in every draft, so `{ $defs: { S: { type: 'string' } }, $ref:
'#/$defs/S', type: 'integer' }` with `coerceTypes` turned `'12'`, which the
validator accepts, into `12`, which it rejects; a draft-07 default beside a
`$ref` is written `{ allOf: [{ $ref: '…' }], default: … }`, or the document
declares 2019-09 or later.*

A `patternProperties` key is a pattern source here as in the validator, so
both cover the same members.

Member schemas **compose the way JSON Schema says they do**: a member covered
by `properties` *and* by one or more matching `patternProperties` is
normalized by every one of them, in that order, and `additionalProperties`
applies only to a member nothing else covered. A materialized `default` runs
through its own property's normalizer too, so a defaulted `{ port: '8080' }`
is shaped exactly like a supplied one rather than keeping its string.

`allOf` branches compose **in declaration order, once**: a `$ref` first, then
each branch, then the schema's own keywords, every step working on what the
step before it returned. That order is the contract, and the normalizer does
not iterate branches to a fixed point. The consequence shows when one branch
supplies a default and another coerces the same member: a default's copy runs
through its own member's normalizers and the steps after the one filling it,
not the ones before, and is filled only where the validator accepts it there
(below):

```javascript
const schema = {
  allOf: [
    { properties: { count: { type: 'integer' } } },   // coerces, but runs first
    { properties: { count: { default: '42' } } },     // supplies the default after
  ],
};
const normalize = compileNormalizer(schema, { useDefaults: true, coerceTypes: true });

normalize({});                // {}            - '42' would stay a string the integer type refuses
normalize({ count: '42' });   // { count: 42 } - a supplied member is coerced
```

Fill it by putting the `type` and the `default` on the same property schema,
or by listing the branch that supplies the default first: its copy then runs
through the coercing branch after it, and `{ count: 42 }` is filled. Defining
cross-branch default processing would change the order existing normalizers
rely on, so the order stays as declared. *Upgrade: the default was filled as
`'42'`, which the validator refuses, and a second application coerced it.*

**The validator decides each default, against the schemas it meets at its
place.** The objects that may apply at an object's place are the one holding
the default and the ones beside it (a `$ref` target, the other `allOf`
branches), which apply wherever it does, and the ones under a branch (`anyOf`,
`oneOf`, `not`, `if`/`then`/`else`, `dependentSchemas`, `dependencies`, a
dynamic reference's targets), which apply as the instance decides; at a
member's or an item's place, every subschema the objects of its parent apply
there (`properties`, matching `patternProperties`, `additionalProperties`, the
items keywords). A default is **never filled** where one that applies for
certain refuses its copy as the place ends up holding it — its own schema,
another object's schema for the member, a matching `patternProperties`, an
`additionalProperties` it is not declared beside (by `properties` or a
matching `patternProperties`) or, from 2019-09 on, an `unevaluatedProperties`
it is not evaluated under, `false` among them — or its name
(`propertyNames`), since the validator would refuse the normalized value
where it accepted the input: `{ allOf: [{ properties: { a: { default: 'x' } }
}], properties: { b: {} }, additionalProperties: false }`, `{ allOf: [{
properties: { a: { default: 'x' } } }], additionalProperties: { type:
'integer' } }` and `{ properties: { a: { type: 'integer', default: 'x' } } }`
leave `{}` as it is. Where the member can change another answer — an object
under a branch refuses it, or one counts the members (`maxProperties`),
compares the whole object (`enum`, `const`) or reads its presence
(`dependentRequired`, `dependentSchemas`, `dependencies` naming it, and under a
branch `required` or `minProperties`) — it is **filled per instance**, where
every schema applied at the place answers the filled object as it answered
the object without it: under `{ properties: { a: { default: 1 }, b: {} },
dependentRequired: { a: ['b'] } }` `{}` stays `{}` and `{ b: 2 }` becomes `{ b:
2, a: 1 }`, and a default an `anyOf` branch's `additionalProperties: false`
refuses is filled where another branch accepts the filled object. A default
filled always costs nothing per call; one filled per instance costs a
validation of the object at its place for each schema applied there (the
validator the checks run on is described below). `unfilledDefaults(schema, options)` names, by the schema object
whose `properties` declares each, the defaults a normalizer compiled with
those options never fills or fills per instance, and `@jarenjs/emit` reads
it. *Upgrade: a default was kept out only where an `additionalProperties:
false` or `unevaluatedProperties: false` refused its member by name, so a
default its own schema refuses, a schema-valued `additionalProperties` it
meets, `{ properties: { a: { default: 1 } }, maxProperties: 0 }`, `{ allOf:
[{ properties: { a: { default: 1 } } }, { properties: { a: false } }] }`, a
`dependentRequired`, a `dependentSchemas` bringing a closer of the other
members into force (`{ b: 1 }` under `{ properties: { a: { default: 1 }, b: {}
}, dependentSchemas: { a: { properties: { a: {} }, additionalProperties: false
} } }`), an object `enum`, and a `not`, `if` or `oneOf` reading its presence
turned an instance the validator accepts into one it refuses; each now stays
as sent. A closer under a branch kept a default out whatever branch the
instance took: `{ properties: { a: { default: 'x' } }, anyOf: [{ properties: {
b: {} }, additionalProperties: false }, {}] }` now fills `{}` to `{ a: 'x' }`,
which the validator accepts. Before that, a default was filled wherever a
by-name closer at its place refused it: the 2020-12 `{ $defs: { s: { type:
'object', properties: { a: { type: 'string', default: 'x' } } } }, $ref:
'#/$defs/s', properties: { b: { type: 'integer' } }, additionalProperties: false
}` turned `{}` into `{ a: 'x' }`; it stays `{}`.*

A default is also kept only where **the places above it that read their whole
value** answer as they answer without it. Such a place holds an `enum`, a
`const` or a `uniqueItems`, or an instance reference below it climbs back to
it (a `$data` or `data` pointer such as `1/a`); a reference that may read
anywhere (a pointer from the root, `/a`, or a `$query`) makes the root such a
place. A call that filled a default below one also runs the value through the
same steps without those defaults, and keeps the defaults where every schema
applied at the place answers the two values alike; else it returns the value
normalized without them (coerced, trimmed and stripped as before). All the
defaults below the place are kept or left out together, after each such place
below it has decided, and a value refused both ways keeps them. Deciding them
together never fills into a refusal; it can fill less than one at a time would:
`{ o: {} }` under `{ enum: [{ o: {} }, { o: { a: 1 } }], properties: { o: {
properties: { a: { default: 1 }, b: { default: 2 } } } } }` stays `{ o: {} }`,
though `{ o: { a: 1 } }` is valid. With `createValidator`, an instance
reference in a document the validator it returns holds is read as one in the
document itself: holding `{ $id: 'https://x.test/b.json', maximum: { $data:
'1/a' } }`, `{ properties: { a: { default: 5 }, b: { $ref:
'https://x.test/b.json' } } }` leaves `{ b: 9 }` as it is. So `{ enum: [{
o: {} }], properties: { o: { properties: { a: { default: 1 } } } } }` leaves `{
o: {} }` as it is, and `{ properties: { a: { default: 5 }, b: { maximum: {
$data: '1/a' } } } }` leaves `{ b: 9 }` as it is and fills `{ b: 3 }` to `{ b:
3, a: 5 }`. A document without such a place pays nothing per call; one with it
pays the second pass, and two validations of each schema applied at the place,
only on a call that filled a default below it. `unfilledDefaults` names every default below such a
place. *Upgrade: those places were not read, so an `enum`, a `const` or a
`uniqueItems` above the object (`[{}, { a: 1 }]` under `{ uniqueItems: true,
items: { properties: { a: { default: 1 } } } }`) and a `$data` reading a sibling
turned a valid input into a value the validator refuses; each now stays as
sent.*

The checks run on one validator holding the document, built and compiled once
per normalizer, at the first check: when the normalizer compiles, or on the
first call that reaches a default filled per instance (with `createValidator`,
also when the normalizer compiles where a `$ref` names another document, to read
it). A normalizer with no
`default` in its document, or with `useDefaults` off, builds none; a bundle that
imports `compileNormalizer` carries the validator. Without `createValidator`
that validator has the normalizer's bounds and nothing else: it counts string
length in graphemes, registers no format, and holds no other document. With
`createValidator`, a function of the normalizer's bounds (`{ maxReferenceDepth,
maxSchemaDepth }`) that returns a new `JarenValidator` configured as the one you
validate with — its options such as `lengthUnit`, its formats, the documents it
holds — the checks answer as that validator does. It is called at most once per
normalizer, and the normalizer registers the document and its dialects in what
it returns, so return a new validator, never the one you validate with; pass
the bounds among its options, or the checks read only as deep as its own
bounds. A default whose check reaches a document the checking validator does not
hold (a `$ref` to another document) is filled as written; every other default is
decided, one below a subschema a `$ref` reaches under a keyword no draft defines
(`#/x/…`) as its `$defs` twin is. *Upgrade: under `lengthUnit:
'codepoint'` a default of two code points beside `maxLength: 1` was filled, and
one beside `minLength: 2` was left out, the reverse of what that validator
answers; a default its `format` refuses, and one beside a `$ref` to a document
only that validator holds, were filled; each now answers as that validator does
when it is passed as `createValidator`. A default below a subschema a `$ref`
reaches under a keyword no draft defines was not checked at all, so `{
properties: { v: { $ref: '#/x/m' } }, x: { m: { properties: { a: { type:
'integer', default: 'x' } } } } }` turned `{ v: {} }` into `{ v: { a: 'x' } }`,
which the validator refuses; it now stays `{ v: {} }`, as under `$defs`.*

Not walked: `anyOf`, `oneOf`, `if`/`then`/`else`, `not`. Which branch applies
is only known after validating, and normalizing under one branch can change
which branch validates — so guessing would be worse than declining. There is
also no transform hook: an arbitrary transform is application code, not
schema semantics, and belongs on your side of the boundary.

### The coercion table

Coercion exists to decode transport encodings — query strings, form fields,
environment variables, CSV cells — where everything arrives as a string. It
is conservative on purpose: a value it cannot convert unambiguously is passed
through unchanged, so validation reports the type error instead of the
normalizer hiding it.

| Declared `type` | Converted | Left alone |
|---|---|---|
| `number` | a string that is exactly a JSON number (`'1e5'`, `'-0.5'`) | `'0x10'`, `'1_000'`, `''`, `'Infinity'` |
| `integer` | as `number`, when the result is a safe integer | `'4.5'`, integer strings outside ±(2⁵³−1) |
| `boolean` | `'true'`, `'false'` | `'yes'`, `'1'`, `0` |
| `string` | finite numbers and booleans | objects, arrays, `null` |
| `null` | `'null'` | `''`, `0`, `false` |

A union `type` (`['string', 'number']`) gives no single target, so coercion is
skipped rather than guessed. Trimming runs before coercion, so `'  42  '`
decodes for an integer field.

### Structure sent as JSON text

A model calling a tool often sends a nested object or array as its JSON
*text*: one quoted string where the schema wants the structure. Validation
refuses it as a string, and the repair costs the model another round trip.
`coerceJsonText` decodes that string where the schema says what it must be,
at any depth, and then normalizes inside the decoded value, so `coerceTypes`,
`useDefaults` and `removeAdditional` apply to its members as they would to
a member sent as structure:

```js
import { compileNormalizer } from '@jarenjs/validate/normalize';
import { JarenValidator } from '@jarenjs/validate';

const searchArgs = {
  type: 'object',
  properties: {
    query: { type: 'string' },
    filter: {
      type: 'object',
      properties: {
        tags: { type: 'array', items: { type: 'string' } },
        limit: { type: 'integer', default: 10 },
      },
      additionalProperties: false,
    },
  },
  required: ['query', 'filter'],
};
const normalize = compileNormalizer(searchArgs, {
  coerceJsonText: true, coerceTypes: true, useDefaults: true,
});
const validate = new JarenValidator().compile(searchArgs);

// The arguments as the model sent them: `filter` is JSON text, and `tags`
// inside it is JSON text again.
const call = { query: 'jaren', filter: '{"tags":"[\\"json\\",\\"schema\\"]"}' };
console.log(validate(call));                  // false
const args = normalize(call);
console.log(JSON.stringify(args), validate(args));
// {"query":"jaren","filter":{"tags":["json","schema"],"limit":10}} true
```

A string is decoded only where it cannot be what was meant:

- **The node's own `type` names `object` or `array` and not `string`.** A
  node without a `type`, or with `type: ['string', 'object']`, accepts the
  string as sent, so it stays a string. The strict-profile
  spelling `type: ['object', 'null']` decodes; the text `'null'` stays text.
- **Unions are not chosen by trying a parse.** `anyOf` and `oneOf` are not
  walked (above), so a member typed only through their branches stays a
  string. `allOf` branches and `$ref` targets are walked and decode by their
  own `type`. The keywords beside a `$ref` decode only where the declared
  draft asserts them (2019-09 and later); in a draft-07 document, or one
  declaring no draft, the validator ignores them by default, so nothing in
  them decodes (their `type`, `allOf`, `properties`, `items`) and the
  reference's target decides.
- **Text that does not decode to the wanted container stays as sent.**
  Malformed JSON, the JSON text of a scalar (`'42'`, `'"{}"'`), or an array's
  text where an object is wanted is returned unchanged, and validation
  reports it as the wrong type.
- **What decodes is still validated.** A decoded object that misses a
  required member is reported at its own instance path (`/filter`), not
  hidden by the normalizer.

A second pass changes nothing: a decoded container is no longer a string,
and text that did not decode does not decode the next time either. With
`trimStrings` on the same node, the decode reads the trimmed text, as
coercion does, so `'\u00a0{"a":1}'` decodes in the first pass rather than
trimming into text the second pass would decode. Decoding
uses `JSON.parse`, so an integer beyond ±(2⁵³−1) inside the text becomes the
nearest double, as it would in the call's outer JSON.

### Reading references without the validator

`compileNormalizer` checks each default with the validator, so importing
`@jarenjs/validate/normalize` loads the validator and, through it,
`@jarenjs/json`'s query compiler. A reader that only resolves a schema's
references imports `@jarenjs/validate/references`: the same functions the
normalizer resolves through (`collectSameDocumentAnchors`,
`resolveSameDocumentRef`, `indexSchemaResources`, `resolveSchemaReference`,
`schemaPlace`, `referenceText` and `readsRefAlone`, with
`createSchemaPatternTester` and `detectSchemaDraft`), from a module that
imports neither. A bundler drops what an import does not use; Node's module
loader loads every module a static import names, so for a server the subpath
is what it pays at startup. `@jarenjs/contract`'s HTTP transport reads a
contract's references through it.

```javascript
import { collectSameDocumentAnchors, resolveSameDocumentRef } from '@jarenjs/validate/references';

const schema = {
  $defs: { userId: { $anchor: 'user-id', type: 'string', minLength: 1 } },
  properties: { owner: { $ref: '#user-id' } },
};
const anchors = collectSameDocumentAnchors(schema);       // Map { 'user-id' => the $defs member }
resolveSameDocumentRef('#user-id', schema, anchors);      // { $anchor: 'user-id', type: 'string', minLength: 1 }
resolveSameDocumentRef('#/$defs/userId', schema, anchors); // the same object
resolveSameDocumentRef('other.json#/a', schema, anchors); // undefined: another document is not followed
```

## Strict structured-output profiles

A provider's strict structured-output mode decodes only answers its schema
subset can describe: one self-contained document, every object closed
(`additionalProperties: false`) with every declared member `required`,
`anyOf` but no `oneOf`, and few value keywords. Most schemas a host writes
have optional members, so a host either turns strict mode off or derives a
second schema by hand. `deriveStrictProfile` (`@jarenjs/validate/strict-profile`)
derives it, together with the map that turns a strict answer back into the
original's shape:

```js
import { JarenValidator } from '@jarenjs/validate';
import { deriveStrictProfile } from '@jarenjs/validate/strict-profile';

const patchSchema = {
  type: 'object',
  required: ['ops'],
  properties: { ops: { type: 'array', items: { $ref: '#/$defs/op' } } },
  $defs: {
    op: {
      type: 'object',
      required: ['op', 'path'],
      properties: {
        op: { enum: ['add', 'replace', 'remove'] },
        path: { type: 'string', pattern: '^/' },
        value: { type: 'string' },
      },
    },
  },
};

const strict = deriveStrictProfile(patchSchema);
// strict.schema.$defs.op:
// { type: 'object', required: ['op', 'path', 'value'],
//   properties: { op: { enum: ['add', 'replace', 'remove'] },
//     path: { type: 'string', description: '(strict profile: pattern "^/" is relaxed here; the original schema enforces it)' },
//     value: { type: ['string', 'null'] } },
//   additionalProperties: false }

// A stand-in for a provider called in strict mode: it answers in the
// profile's shape, so a member the original lets be absent arrives as null.
const provider = async (request) => {
  void request.schema;
  return { ops: [{ op: 'remove', path: '/draft', value: null }, { op: 'add', path: '/title', value: 'Q3' }] };
};
const answer = await provider({ schema: strict.schema, strict: true });

const patch = strict.fromProfile(answer);
const check = new JarenValidator().compile(patchSchema);
console.log(JSON.stringify(patch), check(patch));
// {"ops":[{"op":"remove","path":"/draft"},{"op":"add","path":"/title","value":"Q3"}]} true
```

What the derivation does, node by node:

- **References are bundled.** Every `$ref` the schema uses — into itself, or
  into a document passed as `references` (each with an absolute `$id`) — is
  rewritten to `#/$defs/<name>` of the one profile document (names made
  provider-safe stay distinct: `a b` and `a_b` become `a_b` and `a_b_2`). A
  recursive reference stays recursive. A `$ref` the original reads alone —
  before draft 2019-09, or where no draft is declared — is carried alone, its
  siblings (an `$id` among them) dropped as the original ignores them; a
  reference to `true` is carried as JSON text, and one to `false` is a member
  the closed object leaves out, as a member declared `false` is. A root
  `$ref` beside `definitions` or `$defs` — `{ "$ref": "#/definitions/Root",
  "definitions": { … } }`, the shape draft-07 generators emit — derives as
  the validator compiles it. *Upgrade: an undeclared or draft-07 root `$ref`
  was refused `JK0008` naming an `$id` the schema never wrote.*
- **Objects are closed and every member is required.** An optional member's
  type is widened to also admit `null`. A member whose original schema
  already admits `null` is left as it is.
- **What the profile does not carry moves into `description`.** `pattern`,
  `format`, lengths, bounds, `uniqueItems`, `contains`, `not` and every other
  keyword outside the strict subset are restated in the node's description,
  where the model still reads them; `oneOf` becomes `anyOf`, and an `allOf`
  of one branch becomes that branch. `relaxSchema` is that rule on its own.
  An annotation the original never enforces (`default`, `examples`,
  `deprecated`, `readOnly`, `writeOnly`), `errorMessage` and an `x-` keyword are dropped
  with no note, since a note tells the model the original enforces it.
- **A value of any shape is carried as JSON text.** A member that accepts
  any value (`{}`, `true`, a node with no type), a free-form
  `{ "type": "object" }`, the items of an array with no `items` schema, a
  tuple (`prefixItems`) and an object or array whose `enum` or `const` lists
  an object or an array (its values restated) become a `string` whose
  description says to write
  the value as JSON; `fromProfile` parses it, and the original judges what
  it decodes to. Beside a union branch that also takes a string, the text is
  boxed as `{ "json": "…" }` so the two cannot be read for each other.
- **A map is carried as entries.** An object whose members come from
  `patternProperties` or a schema-valued `additionalProperties` becomes an
  array of closed `{ key, value }` objects (the name patterns restated on
  `key`: which names take a pattern's value schema, and which names a
  pattern declared `false` lets no member carry); `fromProfile` builds the
  object back. Where entries stand beside an array in one union — read
  through its references and nested unions — the empty map and the empty
  array would both be `[]`, so that union also gains the closed object with
  no members, `{ "type": "object", "properties": {}, "additionalProperties":
  false, "required": [] }`: the empty map is written `{}`, its own JSON, and
  `[]` is the empty array. The lowest union holding both gains it; one that
  already reaches such an object, and a map the original never lets be empty
  there, gain none, and every other profile is unchanged. *Upgrade: a name a
  `false` pattern refuses was restated as taking that pattern's value
  schema; beside an array an empty map was written `[]` and read back as
  whichever of the two stands first, so the query grammar's empty map `{}`
  and an element with no attributes (`["ul", {}, "$.tags[*]"]`) came back as
  empty arrays.*
- **An object beside `allOf`, `anyOf` or `oneOf` is distributed** when its
  branches only add, require or narrow members: each `allOf` branch is
  folded into the object, and the object is copied into each `anyOf` branch
  as a closed object of its own. A branch that names a member the object
  also declares narrows it exactly when one side is an `enum` or `const`
  (the values the other side accepts are kept) or only adds value keywords;
  a branch closed with `additionalProperties: false` keeps its own members,
  and so does an object closed so beside its branches: a member only a
  branch declares leaves it, and a branch that requires one accepts nothing.
- **A root that is not one closed object is wrapped** as the one member
  `value` (strict modes take an object at the root); `fromProfile` unwraps it.

**What a derivation costs.** Where the derivation needs the original's own
answer — whether an optional member's schema accepts `null`, which values of
a narrowed `enum` a member keeps, whether a map beside an array may be empty
— it compiles the original once at that place, and once at the root, and
each compile reads only what that place references. So a derivation costs a
compile per place it asks, each costing what the place references. The two
maps compile the same way on first use (`toProfile` at the union branches it
asks, `fromProfile` the profile and the branches whose readings differ) and
keep those compiles for every later value. A derivation is a build-time or
start-up step: derive the profile once and keep what it returns — the schema
to send, and the maps to read each answer with.

**What a `null` in a strict answer means.** A strict profile requires every
member, so a model has no way to leave one out: at a member the original
does not require, a `null` is the profile's spelling of the member left out,
and `fromProfile` removes it — whether the member's own schema refuses
`null` (the profile widened it: when the profile is derived, the original's
validator is asked whether each optional member's schema accepts `null`) or
admits it (`['string', 'null']`, a `$ref` to a nullable definition, an
`anyOf` with a `null` branch, an `enum` that lists `null`). A `null` stays
in one case: the original refuses the answer without the member and accepts
it with the `null` — something else requires the member to be present, as
`dependentRequired` or `minProperties` can — and then no more nulls stay
than the original needs. A member the original requires keeps its `null`.
So an explicit `null` at an optional member does not travel through a
strict answer: to carry one, require the member, which leaves `null` its
one spelling. *Upgrade: a `null` at an optional member whose schema admits
`null` was kept unless the original refused the answer with it, so an
answer that left a clause out read back with the clause `null` — a FLWOR's
unused `$where` then let no item pass, and its `$orderby` was refused
`JQ2005`.*

**Which branch of a union a value is.** `toProfile` is the forward map, for
few-shot examples and tests: absent members filled with `null`, members the
profile closed out dropped, and at a union the value written in the branch
it belongs to, the first whose original schema accepts it (a value the
original refuses in every branch is written in the first branch its filled
value fits, else as it is). `fromProfile` reads an answer through every
branch the profile accepts it in; where two read it differently, it is the
reading of the first branch whose original accepts what that branch reads,
and where none does the answer stays as written, for the original to
refuse. Where entries stand beside an array, `{}` is the empty map and `[]`
the empty array, whichever branch stands first. *Upgrade: `toProfile` took
the first branch whose filled value the profile accepted, so a value of one
closed branch could be written as another whose members admit `null`
(`{ "b": "x" }` as `{ "a": null }`); and an answer two branches read
differently was returned as written, its entries and JSON text unread.*

**The original stays the authority.** Everything the profile drops is a
relaxation, so validate what `fromProfile` returns with the original
schema: for every instance the original accepts, `toProfile` gives one the
profile accepts, and for every answer the profile accepts, `fromProfile`
gives one the original accepts, refuses with its own errors, or — for JSON
text that is not JSON (`JK2002`) and entries that repeat a key (`JK2003`) —
refuses itself with a coded `SchemaRuntimeError` naming the place in the
answer. Closing is the one narrowing: a member an open object never
declared cannot be written by a model. A schema a closed profile would read
wrong — a map beside declared members, members contributed or required by
`if`/`then`, a dependency or a branch that is more than members, two
schemas for one member that no `enum` narrows, a `$dynamicRef` — is refused
with a coded `SchemaCompileError` (`JK0102`–`JK0108`, in
[ERROR-MESSAGES](./docs/ERROR-MESSAGES.md#9-coded-refusals)) naming the
place and the repair, never answered with a profile that is silently wrong.
The derivation also compiles the original, so a reference it cannot resolve
is refused then (`JK0009`), not by the first answer, and an `$id` that is no
URI reference is refused `JK0010` at its place, as the validator refuses it.
*Upgrade: a draft-07 or undeclared `$ref` with a sibling `type` was profiled
as that type, which the original never reads; an `enum` or `const` of
objects or arrays was closed into a profile no value satisfies (and
`toProfile` emptied the value); an object closed with
`additionalProperties: false` offered the members its branches declare,
which the original always refuses; an object whose own
`additionalProperties: false` refuses a member a branch requires is now
refused `JK0108`, where a profile no answer satisfies was derived; a
reference to a boolean schema was refused `JK0104`; a malformed `$id` threw
an uncoded `TypeError`; and annotations were restated as enforced.*

**What has no strict form, and how to restate it.** The strict subset has no
conjunction of two schemas, no condition, and no object that is closed and
open at once, so these refusals are its own: the author restates the schema.
Each example is refused with the code at the place shown, and each
restatement derives; every restatement but the map's accepts the same
instances as its example.

| The schema has | Refused | For example | Restated |
|---|---|---|---|
| two schemas for one member, where neither is an `enum` or `const` nor only narrows | `JK0103` at `#/allOf/0/properties/a` | `{ "type": "object", "properties": { "a": { "type": "string" } }, "allOf": [{ "properties": { "a": { "type": "string", "minLength": 1 } } }] }` | the member written once, `{ "type": "object", "properties": { "a": { "type": "string", "minLength": 1 } } }`, or the branch left with value keywords only, `{ "type": "object", "properties": { "a": { "type": "string" } }, "allOf": [{ "properties": { "a": { "minLength": 1 } } }] }` |
| a map beside declared members | `JK0102` at `#` | `{ "type": "object", "properties": { "id": { "type": "string" } }, "additionalProperties": { "type": "number" } }` | the map in a member of its own (another shape, which the host maps back), `{ "type": "object", "properties": { "id": { "type": "string" }, "scores": { "type": "object", "additionalProperties": { "type": "number" } } } }` |
| a branch that is a `$ref`, beside an object type | `JK0103` at `#/allOf/0/%24ref` | `{ "type": "object", "properties": { "a": { "type": "string" } }, "allOf": [{ "$ref": "#/$defs/more" }], "$defs": { "more": { "properties": { "b": { "type": "string" } } } } }` | the referenced members written in the branch, `{ "type": "object", "properties": { "a": { "type": "string" } }, "allOf": [{ "properties": { "b": { "type": "string" } } }] }` |
| a union nested in a branch, beside an object type | `JK0103` at `#/anyOf/0/anyOf` | `{ "type": "object", "properties": { "a": { "type": "string" } }, "anyOf": [{ "anyOf": [{ "properties": { "b": { "type": "string" } }, "required": ["b"] }, { "properties": { "c": { "type": "string" } }, "required": ["c"] }] }] }` | the inner branches as the outer ones, `{ "type": "object", "properties": { "a": { "type": "string" } }, "anyOf": [{ "properties": { "b": { "type": "string" } }, "required": ["b"] }, { "properties": { "c": { "type": "string" } }, "required": ["c"] }] }` |
| `if`/`then`/`else` beside an object type | `JK0103` at `#/if` | `{ "type": "object", "properties": { "kind": { "enum": ["a", "b"] }, "size": { "type": "number" } }, "required": ["kind"], "if": { "properties": { "kind": { "const": "a" } } }, "then": { "required": ["size"] } }` | one branch per case, told apart by the member the condition reads, `{ "type": "object", "properties": { "kind": { "enum": ["a", "b"] }, "size": { "type": "number" } }, "required": ["kind"], "anyOf": [{ "properties": { "kind": { "const": "a" } }, "required": ["size"] }, { "properties": { "kind": { "const": "b" } } }] }` |
| `if`/`then`/`else` in a branch beside an object type | `JK0103` at `#/allOf/0/if` | `{ "type": "object", "properties": { "kind": { "enum": ["a", "b"] }, "size": { "type": "number" } }, "required": ["kind"], "allOf": [{ "if": { "properties": { "kind": { "const": "a" } } }, "then": { "required": ["size"] } }] }` | the same branches, `{ "type": "object", "properties": { "kind": { "enum": ["a", "b"] }, "size": { "type": "number" } }, "required": ["kind"], "anyOf": [{ "properties": { "kind": { "const": "a" } }, "required": ["size"] }, { "properties": { "kind": { "const": "b" } } }] }` |
| an `allOf` of several branches on a node with no type | `JK0103` at `#/allOf` | `{ "allOf": [{ "type": "string" }, { "minLength": 1 }] }` | the conjunction written out, `{ "type": "string", "minLength": 1 }` |

Where the branches of such an `allOf` are themselves unions or references,
writing it out means naming the forms that satisfy every branch. The JTLT
grammar does so for the segment that is a query object: "a query document"
and "an object holding a `$`-prefixed key" are one reference to the union of
the forms that are both, read from the query grammar's own alternatives.
Every grammar and authoring profile of the suite derives. Of its other
schemas, those that put an `if` in a branch do not, and are refused `JK0103`
there: `calendar/rrule` and `calendar/temporal` of `@jarenjs/core`,
`jaren-emit-model` of `@jarenjs/emit`, `jaren-josl-ical` of `@jarenjs/josl`
and `chart-definition` of `@jarenjs/charts`.

**Which strict modes it targets.** The subset is the one OpenAI's
Structured Outputs and strict function calling accept (every member
required, `null` unions for optional ones, `additionalProperties: false`,
an object root, no `allOf`, `oneOf`, `not` or `if`) with the value keywords
narrowed to what Anthropic's structured outputs and strict tool use also
accept (no numeric bounds, lengths or array sizes; these are relaxed into
descriptions as that provider's own SDKs do). Two limits stay with the
host, and the derivation checks neither: Anthropic's strict mode refuses
recursive schemas and `enum` values that are not scalars, and both providers
cap a schema's size.

**A profile's size, against a provider's caps.** `strictProfileSize`
measures a profile — what `deriveStrictProfile` returns, or any schema of the
strict subset — in the numbers those caps are worded in. The caps differ per
provider and change, so none is built in: the host compares the numbers with
the caps of the provider it sends the profile to.

```js
import { deriveStrictProfile, strictProfileSize } from '@jarenjs/validate/strict-profile';

const strict = deriveStrictProfile({
  type: 'object',
  required: ['ops'],
  properties: { ops: { type: 'array', items: { $ref: '#/$defs/op' } } },
  $defs: {
    op: {
      type: 'object',
      required: ['op', 'path'],
      properties: {
        op: { enum: ['add', 'replace', 'remove'] },
        path: { type: 'string', pattern: '^/' },
        value: { type: 'string' },
      },
    },
  },
});
console.log(JSON.stringify(strictProfileSize(strict)));
// {"characters":442,"properties":4,"optionalProperties":0,"unionProperties":1,"definitions":1,"recursiveSchemas":0,"depth":2,"enumValues":3,"largestEnum":3,"largestEnumCharacters":16,"nameCharacters":32}
```

| Number | What it counts | The kind of cap it answers |
|---|---|---|
| `properties` | every member an object declares under `properties`, over the whole document | object properties in all |
| `optionalProperties` | of those, the members their object does not list in `required` | optional parameters; a derived profile has none, since it requires every member |
| `unionProperties` | of those, the members whose schema, read through the definition it references, holds `anyOf` or a list of types | parameters with union types; a derived profile writes each member the original left optional as one |
| `depth` | the levels of object nesting on the deepest path from the root: each object entered counts one, arrays and unions none | levels of nesting |
| `enumValues` | the values of every `enum` together | enum values in all |
| `largestEnum`, `largestEnumCharacters` | the values of the one `enum` that lists the most, and the characters of the one whose values are longest together | the size of a single enum |
| `nameCharacters` | the characters of every property name, definition name, `enum` value and `const` value | the total string length of names and listed values |
| `definitions` | the members of every `$defs` and `definitions` | definitions |
| `recursiveSchemas` | each definition, and the root, that a reference inside it leads back to | a provider that refuses recursive schemas takes a profile only where this is `0` |
| `characters` | the characters of the profile's JSON text, written without whitespace | the size of the schema as text |

For `depth`, a reference is followed into its definition and a path enters
no definition twice, so a loop of references is walked once: a tree whose
items name the root measures the root alone. A loop of more than 512
definitions, or one whose paths take more than 100,000 entries to walk, is
counted end to end — every definition of the loop once — which no path
exceeds, so the number never understates. A reference that names no
definition of the document adds no level. Characters are Unicode code
points, and a listed value that is not a string counts as its JSON text. A
limit on the grammar a provider compiles from a schema has no one number:
`unionProperties`, `optionalProperties` and `characters` are the nearest
signals. At the time of writing, OpenAI's documentation words its caps as
object properties in all, levels of nesting, enum values and the total
string length of names and values, and Anthropic's as optional parameters
and parameters with union types beside limits on the compiled grammar; read
the figures there.

## Error messages & i18n

Every collected error carries a stable message key (`msgid`) and raw
structured `params` next to its rendered `message` — prose is produced at
report time from a **catalog** (a plain object of closures), never on the
validation hot path. The normative spec is
[ERROR-MESSAGES.md](./docs/ERROR-MESSAGES.md).

### The `errorMessage` keyword

Author-supplied messages that override *text*, never structure (no error
aggregation or removal — the deliberate divergence from ajv-errors, whose
two official plugins are mutually incompatible). Registered at schema
compile time, resolved only over the failed set at report time — zero
validation-time cost.

```javascript
// string form: covers the node AND its subtree (quiet oneOf noise)
{ "type": "string", "minLength": 8, "errorMessage": "Use at least 8 characters" }

// map form: per failing keyword, '_' as the node catch-all
{ "type": "integer", "minimum": 18,
  "errorMessage": { "minimum": "Must be an adult", "_": "Invalid age" } }

// required: per missing property
{ "required": ["vatId", "name"],
  "errorMessage": { "required": { "vatId": "VAT id is required for business accounts" } } }

// $query: EBV-false default and per runtime code
{ "$query": { "$le": ["$.start", "$.end"] },
  "errorMessage": { "$query": {
    "default": "start must not be after end",
    "JQ2003": "start/end must be single values" } } }
```

Templates interpolate params: `"errorMessage": "needs {limit} characters"`.

### `$msgid` — translatable authored messages

An `errorMessage` (or forms `x-form.message`) may be a **MessageSpec**
object pointing into the catalog space instead of inline text — that keeps
schema-authored messages translatable:

```javascript
{ "type": "number",
  "errorMessage": { "type": {
    "$msgid": "checkout.total-invalid",       // catalog key
    "message": "Total must be a number"       // fallback when no catalog covers it
  } } }
```

A `$msgid` or a catalog key resolves by own member only, so a name every object
inherits (`constructor`, `toString`, `__proto__`) is an unknown key: the inline
`message` renders, or the keyword's own message when there is none. *Upgrade:
such a `$msgid` used to render the inherited function's result (`[object Undefined]`,
or the parameters object as the message) or throw.*

### Locale packs

```javascript
import { JarenValidator, compileMessageCatalog, localizeErrors } from '@jarenjs/validate';
import { nl } from '@jarenjs/locales';

const catalog = compileMessageCatalog(nl);
const validator = new JarenValidator({ collectErrors: true });
const validate = validator.compile({ type: 'string', minLength: 2 });

const result = validate('x');                 // English messages
localizeErrors(result.errors, catalog);       // Dutch, re-rendered from msgid + params
// 'mag niet minder dan 2 tekens bevatten'
```

The locale is chosen at **report time**; switching locale never recompiles
anything. `localizeErrors` takes the document a standard output format
returned the same way, and renders its every text in the pack (see
[In the reader's language](#in-the-readers-language)). Catalog entries are plain functions, so packs use the platform's
`Intl.PluralRules`/`Intl.NumberFormat` — see
[`@jarenjs/locales`](../locales/README.md) for the pack-authoring guide.

### `messages: false`

For applications that render exclusively through `localizeErrors` (or
their own resolver), skip English rendering entirely:

```javascript
const validator = new JarenValidator({ collectErrors: true, messages: false });
// errors arrive with message: '', params and msgid still set
```

With an output format, `messages: false` leaves every text `''` and the
document still renders through `localizeErrors`.

## Not planned

- **A code-generating backend.** Validators are closures built without `eval` or `new Function`, so they run under a strict Content-Security-Policy; generated source would reach a lower floor on trivial schemas, and the guarantee is worth more than that floor.
- **`errorMessage` maps over `properties` and `items`.** A string `errorMessage` already covers its node and everything under it, which is what those map forms express.
- **Data interpolation by relative pointer in message templates.** A template reads the error's `params`, which already carry the offending values.

## Exports

Every subpath a consumer can import, derived from the manifest by
`npm run docs:derive` (`npm run docs:check` fails when the two drift):

<!--fact:exports.validate-->
| Import | Kind | Declarations |
|---|---|---|
| `@jarenjs/validate` | JavaScript | declared |
| `@jarenjs/validate/core` | JavaScript | declared |
| `@jarenjs/validate/query` | JavaScript | declared |
| `@jarenjs/validate/normalize` | JavaScript | declared |
| `@jarenjs/validate/normalize/core` | JavaScript | declared |
| `@jarenjs/validate/references` | JavaScript | declared |
| `@jarenjs/validate/output` | JavaScript | declared |
| `@jarenjs/validate/load` | JavaScript | declared |
| `@jarenjs/validate/strict-profile` | JavaScript | declared |
| `@jarenjs/validate/package.json` | metadata | — |
<!--/fact-->

## Development

Unit tests live in `test/validate/` at the repository root (`npm run test:validate`). Performance against Ajv is measured over the official test suite with the [benchmark workspace](../../benchmark/README.md) (`node benchmark/profiler.js --profile-all`), which also houses the test-failure debugger, coverage and call-graph tools.

This package's internals — the four-phase compile pipeline, ref flattening, annotation tracking, dynamic scope — are described in its own [ARCHITECTURE](./ARCHITECTURE.md) document. For practical usage recipes (options, lightweight setups, custom formats, pitfalls) see the repository [HOWTO](../../docs/HOWTO.md); for the monorepo picture see the repository [README](../../README.md) and [ARCHITECTURE](../../docs/ARCHITECTURE.md); for what is planned next see the [ROADMAP](../../docs/ROADMAP.md).
