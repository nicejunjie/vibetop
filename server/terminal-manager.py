#!/usr/bin/env python3
"""Entry point for the Vibetop manager. The code is in the manager/ package.

The name is what vibetop-manager.service, the installers and the tools expect.
"""
from manager.app import main

if __name__ == "__main__":
    main()
