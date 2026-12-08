#!/bin/sh
# Example hook: prints one line per event. Set LINKEDIN_ON_EVENT=/abs/path/on-event.sh to use it.
# Variables: LI_EVENT (published | failed | missed | token-expiring | token-refreshed),
#            LI_FILE, LI_AT, LI_URN, LI_URL, LI_MESSAGE
echo "[hook] $LI_EVENT ${LI_FILE:+$(basename "$LI_FILE")} ${LI_URL} ${LI_MESSAGE}"
