#!/usr/bin/env python3
"""Cut a release: raise VERSION by one and set shell/sw.js's build to today's date.

    tools/bump.py            # 1.38.274 -> 1.38.275, v20261227.1 -> v20261227.2
    tools/bump.py --build    # the build only

The build is vYYYYMMDD.N, the day's Nth. Prints the commit subject's start and end.
"""
import datetime
import pathlib
import re
import sys

SW = re.compile(r"^const VERSION = '(v[\d.]+)';", re.M)


def next_build(old, today):
    day, _, n = old[1:].partition('.')
    return 'v%s.%d' % (today, int(n) + 1 if n and day == today else 1)


def bump(root, today, release=True):
    version, sw = root / 'VERSION', root / 'shell/sw.js'
    text = sw.read_text()
    old = SW.search(text)[1]
    new = next_build(old, today)
    sw.write_text(SW.sub("const VERSION = '%s';" % new, text, count=1))
    number = version.read_text().strip()
    if release:
        head, _, last = number.rpartition('.')
        number = '%s.%d' % (head, int(last) + 1)
        version.write_text(number + '\n')
    return 'v%s: … (sw %s->%s)' % (number, old, new)


if __name__ == '__main__':
    if sys.argv[1:] not in ([], ['--build']):
        sys.exit(__doc__)
    print(bump(pathlib.Path(__file__).resolve().parents[1],
               datetime.date.today().strftime('%Y%m%d'), release=not sys.argv[1:]))
