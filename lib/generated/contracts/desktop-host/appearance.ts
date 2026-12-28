// Generated from CV_APPEARANCE by scripts/contracts/desktop-host-appearance.mjs.
export const appearance = {
  "app_icon_get": {
    "request": null,
    "response": {
      "Selected": {
        "iconId": {
          "type": "string"
        }
      }
    },
    "errors": {
      "unauthorized": "unauthorized_sender",
      "unavailable": "host_authority_unavailable",
      "request": "platform_request_invalid",
      "result": "platform_result_invalid"
    },
    "deadlineMs": null
  },
  "app_icon_set": {
    "request": {
      "iconId": [
        "default",
        "light",
        "blue",
        "midnight"
      ]
    },
    "response": {
      "Saved": {
        "ok": {
          "const": true
        },
        "persisted": {
          "const": true
        },
        "iconId": {
          "type": "string"
        },
        "applied": {
          "type": "array",
          "maxItems": 8,
          "items": [
            "window",
            "taskbar",
            "shortcut",
            "dock"
          ]
        },
        "skipped": {
          "type": "array",
          "maxItems": 8,
          "items": [
            "window",
            "taskbar",
            "shortcut",
            "dock"
          ]
        }
      },
      "Denied": {
        "ok": {
          "const": false
        },
        "iconId": {
          "const": "default"
        },
        "error": {
          "const": "unauthorized_sender"
        }
      },
      "NotSaved": {
        "ok": {
          "const": false
        },
        "persisted": {
          "const": false
        },
        "error": {
          "const": "app_icon_persistence_failed"
        },
        "iconId": {
          "type": "string"
        },
        "applied": {
          "type": "array",
          "maxItems": 8,
          "items": [
            "window",
            "taskbar",
            "shortcut",
            "dock"
          ]
        },
        "skipped": {
          "type": "array",
          "maxItems": 8,
          "items": [
            "window",
            "taskbar",
            "shortcut",
            "dock"
          ]
        }
      },
      "NotApplied": {
        "ok": {
          "const": false
        },
        "persisted": {
          "const": false
        },
        "error": {
          "const": "app_icon_apply_failed"
        },
        "iconId": {
          "type": "string"
        },
        "applied": {
          "type": "array",
          "maxItems": 8,
          "items": [
            "window",
            "taskbar",
            "shortcut",
            "dock"
          ]
        },
        "skipped": {
          "type": "array",
          "maxItems": 8,
          "items": [
            "window",
            "taskbar",
            "shortcut",
            "dock"
          ]
        },
        "rollback": {
          "type": "object",
          "fields": {
            "persisted": {
              "const": true
            },
            "applied": {
              "type": "boolean"
            }
          }
        }
      }
    },
    "errors": {
      "unauthorized": "unauthorized_sender",
      "unavailable": "host_authority_unavailable",
      "request": "platform_request_invalid",
      "result": "platform_result_invalid"
    },
    "deadlineMs": null
  },
  "app_icon_set_badge": {
    "request": {
      "count": 1000000
    },
    "response": {
      "Applied": {
        "ok": {
          "const": true
        },
        "applied": {
          "const": true
        },
        "count": {
          "type": "integer",
          "maximum": 1000000
        }
      },
      "Failed": {
        "ok": {
          "const": false
        },
        "error": {
          "const": "badge_update_failed"
        }
      },
      "Invalid": {
        "ok": {
          "const": false
        },
        "error": {
          "const": "platform_request_invalid"
        }
      }
    },
    "errors": {
      "unauthorized": "unauthorized_sender",
      "unavailable": "host_authority_unavailable",
      "request": "platform_request_invalid",
      "result": "platform_result_invalid"
    },
    "deadlineMs": null
  },
  "get_build_info": {
    "request": null,
    "response": {
      "Info": {
        "appName": {
          "type": "string",
          "maxUtf16": 512
        },
        "version": {
          "type": "string",
          "maxUtf16": 256
        },
        "commit": {
          "type": "string",
          "maxUtf16": 128
        },
        "buildLabel": {
          "type": "string",
          "maxUtf16": 256
        },
        "channel": {
          "type": "string",
          "maxUtf16": 64
        },
        "generatedAt": {
          "type": "string",
          "maxUtf16": 64
        }
      },
      "Unavailable": {
        "ok": {
          "const": false
        },
        "error": {
          "const": "build_info_unavailable"
        }
      }
    },
    "errors": {
      "unauthorized": "unauthorized_sender",
      "unavailable": "host_authority_unavailable",
      "request": "platform_request_invalid",
      "result": "platform_result_invalid"
    },
    "deadlineMs": null
  },
  "notifications_publish": {
    "request": {
      "event": [
        "approval",
        "question",
        "finished",
        "failure"
      ],
      "eventId": 240,
      "providerTaskId": 240,
      "workspaceId": 160,
      "conversationId": 160,
      "workspaceName": 256,
      "approvalId": 240
    },
    "response": {
      "Delivered": {
        "ok": {
          "const": true
        },
        "delivered": {
          "const": true
        },
        "deduplicated": {
          "const": false
        },
        "muted": {
          "const": false
        },
        "playSound": {
          "type": "boolean"
        },
        "href": {
          "type": "string"
        }
      },
      "Duplicate": {
        "ok": {
          "const": true
        },
        "delivered": {
          "const": false
        },
        "deduplicated": {
          "const": true
        },
        "muted": {
          "const": false
        },
        "playSound": {
          "type": "boolean"
        },
        "href": {
          "type": "string"
        }
      },
      "Muted": {
        "ok": {
          "const": true
        },
        "delivered": {
          "const": false
        },
        "deduplicated": {
          "const": false
        },
        "muted": {
          "const": true
        },
        "playSound": {
          "type": "boolean"
        },
        "href": {
          "type": "string"
        }
      },
      "Failed": {
        "ok": {
          "const": false
        },
        "error": {
          "const": "native_notification_delivery_failed"
        },
        "playSound": {
          "const": false
        },
        "href": {
          "type": "string"
        }
      },
      "Invalid": {
        "ok": {
          "const": false
        },
        "error": {
          "const": "activity_notification_request_invalid"
        }
      }
    },
    "errors": {
      "unauthorized": "unauthorized_sender",
      "unavailable": "host_authority_unavailable",
      "request": "activity_notification_request_invalid",
      "result": "activity_notification_result_invalid"
    },
    "deadlineMs": null
  },
  "boot_report_milestone": {
    "request": {
      "event": [
        "session.restored",
        "selection.authorized",
        "studio.interactive"
      ],
      "maxKeys": 16,
      "reserved": [
        "schema",
        "event",
        "utc",
        "elapsedMs",
        "outcome"
      ],
      "maxScalars": 512
    },
    "response": {
      "Accepted": {
        "ok": {
          "const": true
        },
        "recorded": {
          "type": "boolean"
        }
      },
      "Refused": {
        "ok": {
          "const": false
        },
        "recorded": {
          "const": false
        },
        "error": {
          "type": "string"
        }
      }
    },
    "errors": {
      "unauthorized": "unauthorized_sender",
      "unknown": "boot_milestone_unknown",
      "invalid": "boot_milestone_detail_invalid"
    },
    "deadlineMs": null
  },
  "buildSourceMaxBytes": 65536,
  "notificationOptional": [
    "approvalId"
  ],
  "notificationLengthUnit": "utf16"
} as const
