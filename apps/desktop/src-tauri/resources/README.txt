ENJOYTRUCKERS Desktop - Bundled Plugin Resource Directory
========================================================

During CI / release builds, enjoy_telemetry.dll is staged into this directory so
the Windows installer and Microsoft Store (MSIX) package include the exact
telemetry plugin binary without downloading executable code over HTTP at runtime.

Compiled .dll files in this directory are excluded via .gitignore and never
committed directly to source control.
