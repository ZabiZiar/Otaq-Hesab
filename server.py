"""Desktop entry point for the same server packaged inside the Android app."""
from pathlib import Path
import sys

app = Path(__file__).resolve().parent
modules = app / "app" / "src" / "main" / "python"
sys.path.insert(0, str(modules))
import room_server  # Native Android imports the same module directly.

room_server.ROOT = app
room_server.WEB_ROOT = app / "web"
if __name__ == "__main__":
    room_server.main()
