# Optional: Large-File Guard

Trigger when a relevant file is >250 lines.

Search the target symbol first. Read the smallest useful range, typically 80–160 lines around the target. For barrel/index/reducer/init/middleware files, also inspect imports/header and exports/footer. Expand only when evidence requires global context.
