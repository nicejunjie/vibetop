"""The browsers these checks drive. Test tools only: vibetop itself needs none of them."""
import os

HOME = os.path.expanduser(os.environ.get("VIBETOP_LITE_TEST", "~/.cache/vibetop/lite-test"))
CHROMIUM = HOME + "/browsers/chromium-1243/chrome-linux64/chrome"
WEBKIT = HOME + "/test-browsers/webkit-2359/pw_run.sh"

# Ubuntu lets only listed programs build Chromium's sandbox, and a program in a home directory must
# not be on that list. These checks open only pages they serve themselves, so they run without it.
# check-public.py visits real sites and always asks for the sandbox.
SANDBOX = os.environ.get("VIBETOP_LITE_TEST_SANDBOX") == "1"
