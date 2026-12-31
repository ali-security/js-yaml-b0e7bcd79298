'use strict';


var assert = require('assert');
var yaml   = require('../../');


function assertYamlException(fn, pattern) {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof yaml.YAMLException, 'expected YAMLException, got: ' + err);
    assert.ok(pattern.test(err.message), 'expected ' + pattern + ' to match: ' + err.message);
    return;
  }

  assert.fail('expected YAMLException');
}


// Merge-key chain from the advisory: the document grows linearly while the
// number of merged keys grows quadratically (sum of 1..count).
function createMergeChain(count) {
  var lines = [ 'a0: &a0 { k0: 0 }' ];
  var i;

  for (i = 1; i < count; i++) {
    lines.push('a' + i + ': &a' + i + ' { <<: *a' + (i - 1) + ', k' + i + ': ' + i + ' }');
  }

  lines.push('b: *a' + (count - 1));
  return lines.join('\n') + '\n';
}


// GHSA-h67p-54hq-rp68 proof-of-concept: a single anchor holding `keys` keys,
// pulled into one merge sequence `repetitions` times. The input stays
// O(keys + repetitions) while the merge work is O(keys * repetitions) - the
// advisory measured ~3.4s for keys = repetitions = 8000 in 87kb of YAML.
function createRepeatedMergeAliasPattern(repetitions, keys) {
  var pairs   = [];
  var aliases = [];
  var i;

  for (i = 0; i < keys; i++) {
    pairs.push('k' + i + ': 0');
  }

  for (i = 0; i < repetitions; i++) {
    aliases.push('*a');
  }

  return '\na: &a {' + pairs.join(', ') + '}\nb: { <<: [ ' + aliases.join(', ') + ' ] }\n';
}


// Follow-up to the merge-key cap: a merge sequence made of *empty* mappings
// folds no keys at all, so every source used to be processed for free. One
// anchor holding `sources` empty mappings, re-merged `merges` times, keeps the
// document at O(sources + merges) while the parser does O(sources * merges)
// work and the merge-key counter never moves.
function createEmptyMergeSourcePattern(sources, merges) {
  var mappings = [];
  var lines    = [];
  var i;

  for (i = 0; i < sources; i++) {
    mappings.push('{}');
  }

  for (i = 0; i < merges; i++) {
    lines.push('  - <<: *arr');
  }

  return 'arr: &arr [' + mappings.join(', ') + ']\ntargets:\n' + lines.join('\n') + '\n';
}


// `count` copies of `item` joined by `separator` - builds sequence keys whose
// aliases fan out to far more text than the document itself holds.
function repeatJoin(item, count, separator) {
  var items = [];
  var i;

  for (i = 0; i < count; i++) {
    items.push(item);
  }

  return items.join(separator);
}


describe('Pathological tests', function () {
  // Generating the documents below is the only slow part; without the merge-key
  // cap these loads would run for minutes instead of failing fast.
  this.timeout(10000);

  describe('Merge aliases', function () {
    it('throws YAMLException when merge chain exceeds maxTotalMergeKeys', function () {
      assertYamlException(function () {
        yaml.load(createMergeChain(100000));
      }, /merge keys exceeded maxTotalMergeKeys/);
    });

    // Advisory proof-of-concept: ~4000 chained mappings, under 100kb of input,
    // used to burn over a second of CPU. It must now be rejected up front.
    it('rejects the 4000-link merge chain from the advisory', function () {
      assertYamlException(function () {
        yaml.load(createMergeChain(4000));
      }, /merge keys exceeded maxTotalMergeKeys/);
    });

    // A merge sequence repeating the same alias reaches the same cap.
    it('throws YAMLException when a merge sequence exceeds maxTotalMergeKeys', function () {
      var aliases = [];
      var i;

      for (i = 0; i < 20001; i++) {
        aliases.push('*a');
      }

      var src = '\na: &a { k: 0 }\nb: { <<: [ ' + aliases.join(', ') + ' ] }\n';

      assertYamlException(function () {
        yaml.load(src);
      }, /merge keys exceeded maxTotalMergeKeys/);
    });

    // The advisory's own shape: repeated aliases in one merge sequence, all
    // resolving to the same many-key anchor. Unpatched this runs to completion
    // after `keys * repetitions` merge-key visits; the cap now stops it at
    // 10000 because the counter is charged before the "key already set" skip.
    it('rejects the repeated merge-alias pattern from the advisory', function () {
      assertYamlException(function () {
        yaml.load(createRepeatedMergeAliasPattern(3000, 3000));
      }, /merge keys exceeded maxTotalMergeKeys/);
    });

    // Empty merge sources fold no keys, so before the fix they cost nothing
    // against the cap and this document ran for minutes. Each source mapping is
    // now charged one unit, so the sequence is bounded like any other.
    it('counts empty merge sources against maxTotalMergeKeys', function () {
      assertYamlException(function () {
        yaml.load(createEmptyMergeSourcePattern(20000, 20000));
      }, /merge keys exceeded maxTotalMergeKeys/);
    });

    // A modest repeated-alias merge stays well under the cap and keeps working,
    // so the guard does not change semantics for ordinary documents.
    it('still loads a repeated merge-alias document under the cap', function () {
      var doc = yaml.load(createRepeatedMergeAliasPattern(10, 10));

      assert.strictEqual(Object.keys(doc.b).length, 10);
      assert.strictEqual(doc.b.k9, 0);
    });
  });

  describe('Sequence key aliases', function () {
    it('loads a sequence key with large string alias fan-out without expanding it', function () {
      // Unbounded stringification would create a key with over 10 billion characters.
      var source = 'scalar: &s ' + 'x'.repeat(100000) + '\n' +
        '? [' + repeatJoin('*s', 100000, ', ') + ']\n: value\n';

      assert.doesNotThrow(function () { yaml.load(source); });

      var doc = yaml.load(source);
      var key = 'x'.repeat(256) + '...';

      assert.strictEqual(doc[key], 'value');
      assert.deepStrictEqual(Object.keys(doc), [ 'scalar', key ]);
    });

    // A large flat sequence reused as a key through an alias in many mappings:
    // every key used to be the full join of the anchored sequence.
    it('bounds the number of items stringified from an aliased sequence key', function () {
      var lines = [ 'seq: &a [' + repeatJoin('x', 50000, ', ') + ']', 'maps:' ];
      var i;

      for (i = 0; i < 2000; i++) {
        lines.push('  - ? *a');
        lines.push('    : ' + i);
      }

      var doc = yaml.load(lines.join('\n') + '\n');
      var key = repeatJoin('x', 20, ',') + '...';

      assert.strictEqual(doc.seq.length, 50000);
      assert.strictEqual(doc.maps.length, 2000);
      assert.deepStrictEqual(Object.keys(doc.maps[0]), [ key ]);
      assert.strictEqual(doc.maps[1999][key], 1999);
    });

    it('keeps the string identity of small sequence keys', function () {
      assert.deepStrictEqual(Object.keys(yaml.load('? [a, b]\n: v\n')), [ 'a,b' ]);
      assert.deepStrictEqual(Object.keys(yaml.load('? [a, ~, {b: 1}]\n: v\n')), [ 'a,,[object Object]' ]);
      assert.deepStrictEqual(Object.keys(yaml.load('? [' + repeatJoin('a', 20, ', ') + ']\n: v\n')),
        [ repeatJoin('a', 20, ',') ]);
      assert.deepStrictEqual(Object.keys(yaml.load('? [' + repeatJoin('a', 21, ', ') + ']\n: v\n')),
        [ repeatJoin('a', 20, ',') + '...' ]);
    });

    it('still rejects nested arrays inside keys, also through aliases', function () {
      assertYamlException(function () {
        yaml.load('a: &a [x]\n? [b, *a]\n: v\n');
      }, /nested arrays are not supported inside keys/);
    });

    it('does not stringify binary keys', function () {
      assertYamlException(function () {
        yaml.load('? !!binary AAEC\n: v\n');
      }, /binary keys are not supported/);

      assert.deepStrictEqual(Object.keys(yaml.load('? [a, !!binary AAEC]\n: v\n')), [ 'a,[Binary]' ]);
    });
  });
});
