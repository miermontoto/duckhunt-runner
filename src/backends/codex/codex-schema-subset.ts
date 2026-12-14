// generado por test/codex-schema.test.ts (UPDATE_CODEX_SCHEMA=1) desde `codex app-server generate-json-schema --experimental --out` de codex-cli 0.177.4.
// sha256 del recorte: c458079278912e8a507af1aaf47c51cea4caf5f926c2fbe465ec4db325039007 (va a CODEX_VERIFIED de codex-schema.ts). no se edita a mano.
export const CODEX_SCHEMA_SUBSET: unknown = {
  "format": 3,
  "files": {
    "ClientRequest.json": {
      "methods": {
        "initialize": "InitializeParams",
        "thread/resume": "ThreadResumeParams",
        "thread/start": "ThreadStartParams",
        "turn/interrupt": "TurnInterruptParams",
        "turn/start": "TurnStartParams",
        "turn/steer": "TurnSteerParams"
      }
    },
    "ClientNotification.json": {
      "methods": {
        "initialized": null
      }
    },
    "ServerRequest.json": {
      "methods": {
        "account/chatgptAuthTokens/refresh": "ChatgptAuthTokensRefreshParams",
        "applyPatchApproval": "ApplyPatchApprovalParams",
        "attestation/generate": "AttestationGenerateParams",
        "execCommandApproval": "ExecCommandApprovalParams",
        "item/commandExecution/requestApproval": "CommandExecutionRequestApprovalParams",
        "item/fileChange/requestApproval": "FileChangeRequestApprovalParams",
        "item/permissions/requestApproval": "PermissionsRequestApprovalParams",
        "item/tool/call": "DynamicToolCallParams",
        "item/tool/requestUserInput": "ToolRequestUserInputParams",
        "mcpServer/elicitation/request": "McpServerElicitationRequestParams"
      }
    },
    "ServerNotification.json": {
      "methods": {
        "error": "ErrorNotification",
        "item/completed": "ItemCompletedNotification",
        "item/started": "ItemStartedNotification",
        "thread/started": "ThreadStartedNotification",
        "thread/tokenUsage/updated": "ThreadTokenUsageUpdatedNotification",
        "turn/completed": "TurnCompletedNotification",
        "turn/started": "TurnStartedNotification"
      }
    },
    "v1/InitializeParams.json": {
      "properties": {
        "capabilities": {
          "anyOf": [
            {
              "properties": {
                "experimentalApi": {
                  "default": false,
                  "type": "boolean"
                },
                "explicitGatewayOauth": {
                  "type": "boolean"
                },
                "extensions": {
                  "additionalProperties": true,
                  "type": [
                    "object",
                    "null"
                  ]
                },
                "mcpServerOpenaiFormElicitation": {
                  "type": "boolean"
                },
                "optOutNotificationMethods": {
                  "items": {
                    "type": "string"
                  },
                  "type": [
                    "array",
                    "null"
                  ]
                },
                "requestAttestation": {
                  "default": false,
                  "type": "boolean"
                },
                "requiredHumanApproval": {
                  "type": "boolean"
                }
              },
              "type": "object"
            },
            {
              "type": "null"
            }
          ]
        },
        "clientInfo": {
          "properties": {
            "name": {
              "type": "string"
            },
            "title": {
              "type": [
                "string",
                "null"
              ]
            },
            "version": {
              "type": "string"
            }
          },
          "required": [
            "name",
            "version"
          ],
          "type": "object"
        }
      },
      "required": [
        "clientInfo"
      ]
    },
    "v1/InitializeResponse.json": {
      "properties": {
        "codexHome": {
          "allOf": [
            {
              "$ref": "#/definitions/AbsolutePathBuf"
            }
          ]
        },
        "userAgent": {
          "type": "string"
        }
      },
      "required": [
        "codexHome",
        "platformFamily",
        "platformOs",
        "userAgent"
      ]
    },
    "v2/ThreadStartParams.json": {
      "properties": {
        "approvalPolicy": {
          "anyOf": [
            {
              "oneOf": [
                {
                  "enum": [
                    "untrusted",
                    "on-request",
                    "never"
                  ],
                  "type": "string"
                },
                {
                  "additionalProperties": false,
                  "properties": {
                    "granular": {
                      "properties": {
                        "mcp_elicitations": {
                          "type": "boolean"
                        },
                        "request_permissions": {
                          "default": false,
                          "type": "boolean"
                        },
                        "rules": {
                          "type": "boolean"
                        },
                        "sandbox_approval": {
                          "type": "boolean"
                        },
                        "skill_approval": {
                          "default": false,
                          "type": "boolean"
                        }
                      },
                      "required": [
                        "mcp_elicitations",
                        "rules",
                        "sandbox_approval"
                      ],
                      "type": "object"
                    }
                  },
                  "required": [
                    "granular"
                  ],
                  "type": "object"
                }
              ]
            },
            {
              "type": "null"
            }
          ]
        },
        "approvalsReviewer": {
          "anyOf": [
            {
              "enum": [
                "user",
                "auto_review",
                "guardian_subagent"
              ],
              "type": "string"
            },
            {
              "type": "null"
            }
          ]
        },
        "cwd": {
          "type": [
            "string",
            "null"
          ]
        },
        "dynamicTools": {
          "default": null,
          "items": {
            "oneOf": [
              {
                "properties": {
                  "deferLoading": {
                    "type": "boolean"
                  },
                  "description": {
                    "type": "string"
                  },
                  "inputSchema": true,
                  "name": {
                    "type": "string"
                  },
                  "outputSchema": {},
                  "type": {
                    "enum": [
                      "function"
                    ],
                    "type": "string"
                  }
                },
                "required": [
                  "description",
                  "inputSchema",
                  "name",
                  "type"
                ],
                "type": "object"
              },
              {
                "properties": {
                  "description": {
                    "type": "string"
                  },
                  "name": {
                    "type": "string"
                  },
                  "tools": {
                    "items": {
                      "oneOf": [
                        {
                          "properties": {
                            "deferLoading": {
                              "type": "boolean"
                            },
                            "description": {
                              "type": "string"
                            },
                            "inputSchema": true,
                            "name": {
                              "type": "string"
                            },
                            "outputSchema": {},
                            "type": {
                              "enum": [
                                "function"
                              ],
                              "type": "string"
                            }
                          },
                          "required": [
                            "description",
                            "inputSchema",
                            "name",
                            "type"
                          ],
                          "type": "object"
                        }
                      ]
                    },
                    "type": "array"
                  },
                  "type": {
                    "enum": [
                      "namespace"
                    ],
                    "type": "string"
                  }
                },
                "required": [
                  "description",
                  "name",
                  "tools",
                  "type"
                ],
                "type": "object"
              }
            ]
          },
          "type": [
            "array",
            "null"
          ]
        },
        "ephemeral": {
          "type": [
            "boolean",
            "null"
          ]
        },
        "model": {
          "type": [
            "string",
            "null"
          ]
        },
        "permissions": {
          "type": [
            "string",
            "null"
          ]
        }
      },
      "required": []
    },
    "v2/ThreadStartResponse.json": {
      "properties": {
        "activePermissionProfile": {
          "anyOf": [
            {
              "properties": {
                "extends": {
                  "default": null,
                  "type": [
                    "string",
                    "null"
                  ]
                },
                "id": {
                  "type": "string"
                }
              },
              "required": [
                "id"
              ],
              "type": "object"
            },
            {
              "type": "null"
            }
          ],
          "default": null
        },
        "approvalPolicy": {
          "oneOf": [
            {
              "enum": [
                "untrusted",
                "on-request",
                "never"
              ],
              "type": "string"
            },
            {
              "additionalProperties": false,
              "properties": {
                "granular": {
                  "properties": {
                    "mcp_elicitations": {
                      "type": "boolean"
                    },
                    "request_permissions": {
                      "default": false,
                      "type": "boolean"
                    },
                    "rules": {
                      "type": "boolean"
                    },
                    "sandbox_approval": {
                      "type": "boolean"
                    },
                    "skill_approval": {
                      "default": false,
                      "type": "boolean"
                    }
                  },
                  "required": [
                    "mcp_elicitations",
                    "rules",
                    "sandbox_approval"
                  ],
                  "type": "object"
                }
              },
              "required": [
                "granular"
              ],
              "type": "object"
            }
          ]
        },
        "approvalsReviewer": {
          "allOf": [
            {
              "enum": [
                "user",
                "auto_review",
                "guardian_subagent"
              ],
              "type": "string"
            }
          ]
        },
        "cwd": {
          "$ref": "#/definitions/AbsolutePathBuf"
        },
        "instructionSources": {
          "default": [],
          "items": {
            "$ref": "#/definitions/LegacyAppPathString"
          },
          "type": "array"
        },
        "model": {
          "type": "string"
        },
        "sandbox": {
          "allOf": [
            {
              "oneOf": [
                {
                  "properties": {
                    "type": {
                      "enum": [
                        "dangerFullAccess"
                      ],
                      "type": "string"
                    }
                  },
                  "required": [
                    "type"
                  ],
                  "type": "object"
                },
                {
                  "properties": {
                    "networkAccess": {
                      "default": false,
                      "type": "boolean"
                    },
                    "type": {
                      "enum": [
                        "readOnly"
                      ],
                      "type": "string"
                    }
                  },
                  "required": [
                    "type"
                  ],
                  "type": "object"
                },
                {
                  "properties": {
                    "networkAccess": {
                      "allOf": [
                        {
                          "enum": [
                            "restricted",
                            "enabled"
                          ],
                          "type": "string"
                        }
                      ],
                      "default": "restricted"
                    },
                    "type": {
                      "enum": [
                        "externalSandbox"
                      ],
                      "type": "string"
                    }
                  },
                  "required": [
                    "type"
                  ],
                  "type": "object"
                },
                {
                  "properties": {
                    "excludeSlashTmp": {
                      "default": false,
                      "type": "boolean"
                    },
                    "excludeTmpdirEnvVar": {
                      "default": false,
                      "type": "boolean"
                    },
                    "networkAccess": {
                      "default": false,
                      "type": "boolean"
                    },
                    "type": {
                      "enum": [
                        "workspaceWrite"
                      ],
                      "type": "string"
                    },
                    "writableRoots": {
                      "default": [],
                      "items": {
                        "type": "string"
                      },
                      "type": "array"
                    }
                  },
                  "required": [
                    "type"
                  ],
                  "type": "object"
                }
              ]
            }
          ]
        },
        "thread": {
          "$ref": "#/definitions/Thread"
        }
      },
      "required": [
        "approvalPolicy",
        "approvalsReviewer",
        "cwd",
        "model",
        "modelProvider",
        "sandbox",
        "thread"
      ]
    },
    "v2/ThreadResumeParams.json": {
      "properties": {
        "approvalPolicy": {
          "anyOf": [
            {
              "oneOf": [
                {
                  "enum": [
                    "untrusted",
                    "on-request",
                    "never"
                  ],
                  "type": "string"
                },
                {
                  "additionalProperties": false,
                  "properties": {
                    "granular": {
                      "properties": {
                        "mcp_elicitations": {
                          "type": "boolean"
                        },
                        "request_permissions": {
                          "default": false,
                          "type": "boolean"
                        },
                        "rules": {
                          "type": "boolean"
                        },
                        "sandbox_approval": {
                          "type": "boolean"
                        },
                        "skill_approval": {
                          "default": false,
                          "type": "boolean"
                        }
                      },
                      "required": [
                        "mcp_elicitations",
                        "rules",
                        "sandbox_approval"
                      ],
                      "type": "object"
                    }
                  },
                  "required": [
                    "granular"
                  ],
                  "type": "object"
                }
              ]
            },
            {
              "type": "null"
            }
          ]
        },
        "approvalsReviewer": {
          "anyOf": [
            {
              "enum": [
                "user",
                "auto_review",
                "guardian_subagent"
              ],
              "type": "string"
            },
            {
              "type": "null"
            }
          ]
        },
        "cwd": {
          "type": [
            "string",
            "null"
          ]
        },
        "model": {
          "type": [
            "string",
            "null"
          ]
        },
        "permissions": {
          "type": [
            "string",
            "null"
          ]
        },
        "threadId": {
          "type": "string"
        }
      },
      "required": [
        "threadId"
      ]
    },
    "v2/ThreadResumeResponse.json": {
      "properties": {
        "activePermissionProfile": {
          "anyOf": [
            {
              "properties": {
                "extends": {
                  "default": null,
                  "type": [
                    "string",
                    "null"
                  ]
                },
                "id": {
                  "type": "string"
                }
              },
              "required": [
                "id"
              ],
              "type": "object"
            },
            {
              "type": "null"
            }
          ],
          "default": null
        },
        "approvalPolicy": {
          "oneOf": [
            {
              "enum": [
                "untrusted",
                "on-request",
                "never"
              ],
              "type": "string"
            },
            {
              "additionalProperties": false,
              "properties": {
                "granular": {
                  "properties": {
                    "mcp_elicitations": {
                      "type": "boolean"
                    },
                    "request_permissions": {
                      "default": false,
                      "type": "boolean"
                    },
                    "rules": {
                      "type": "boolean"
                    },
                    "sandbox_approval": {
                      "type": "boolean"
                    },
                    "skill_approval": {
                      "default": false,
                      "type": "boolean"
                    }
                  },
                  "required": [
                    "mcp_elicitations",
                    "rules",
                    "sandbox_approval"
                  ],
                  "type": "object"
                }
              },
              "required": [
                "granular"
              ],
              "type": "object"
            }
          ]
        },
        "approvalsReviewer": {
          "allOf": [
            {
              "enum": [
                "user",
                "auto_review",
                "guardian_subagent"
              ],
              "type": "string"
            }
          ]
        },
        "cwd": {
          "$ref": "#/definitions/AbsolutePathBuf"
        },
        "instructionSources": {
          "default": [],
          "items": {
            "$ref": "#/definitions/LegacyAppPathString"
          },
          "type": "array"
        },
        "model": {
          "type": "string"
        },
        "sandbox": {
          "allOf": [
            {
              "oneOf": [
                {
                  "properties": {
                    "type": {
                      "enum": [
                        "dangerFullAccess"
                      ],
                      "type": "string"
                    }
                  },
                  "required": [
                    "type"
                  ],
                  "type": "object"
                },
                {
                  "properties": {
                    "networkAccess": {
                      "default": false,
                      "type": "boolean"
                    },
                    "type": {
                      "enum": [
                        "readOnly"
                      ],
                      "type": "string"
                    }
                  },
                  "required": [
                    "type"
                  ],
                  "type": "object"
                },
                {
                  "properties": {
                    "networkAccess": {
                      "allOf": [
                        {
                          "enum": [
                            "restricted",
                            "enabled"
                          ],
                          "type": "string"
                        }
                      ],
                      "default": "restricted"
                    },
                    "type": {
                      "enum": [
                        "externalSandbox"
                      ],
                      "type": "string"
                    }
                  },
                  "required": [
                    "type"
                  ],
                  "type": "object"
                },
                {
                  "properties": {
                    "excludeSlashTmp": {
                      "default": false,
                      "type": "boolean"
                    },
                    "excludeTmpdirEnvVar": {
                      "default": false,
                      "type": "boolean"
                    },
                    "networkAccess": {
                      "default": false,
                      "type": "boolean"
                    },
                    "type": {
                      "enum": [
                        "workspaceWrite"
                      ],
                      "type": "string"
                    },
                    "writableRoots": {
                      "default": [],
                      "items": {
                        "type": "string"
                      },
                      "type": "array"
                    }
                  },
                  "required": [
                    "type"
                  ],
                  "type": "object"
                }
              ]
            }
          ]
        },
        "thread": {
          "$ref": "#/definitions/Thread"
        }
      },
      "required": [
        "approvalPolicy",
        "approvalsReviewer",
        "cwd",
        "model",
        "modelProvider",
        "sandbox",
        "thread"
      ]
    },
    "v2/TurnStartParams.json": {
      "properties": {
        "approvalPolicy": {
          "anyOf": [
            {
              "oneOf": [
                {
                  "enum": [
                    "untrusted",
                    "on-request",
                    "never"
                  ],
                  "type": "string"
                },
                {
                  "additionalProperties": false,
                  "properties": {
                    "granular": {
                      "properties": {
                        "mcp_elicitations": {
                          "type": "boolean"
                        },
                        "request_permissions": {
                          "default": false,
                          "type": "boolean"
                        },
                        "rules": {
                          "type": "boolean"
                        },
                        "sandbox_approval": {
                          "type": "boolean"
                        },
                        "skill_approval": {
                          "default": false,
                          "type": "boolean"
                        }
                      },
                      "required": [
                        "mcp_elicitations",
                        "rules",
                        "sandbox_approval"
                      ],
                      "type": "object"
                    }
                  },
                  "required": [
                    "granular"
                  ],
                  "type": "object"
                }
              ]
            },
            {
              "type": "null"
            }
          ]
        },
        "approvalsReviewer": {
          "anyOf": [
            {
              "enum": [
                "user",
                "auto_review",
                "guardian_subagent"
              ],
              "type": "string"
            },
            {
              "type": "null"
            }
          ]
        },
        "cwd": {
          "type": [
            "string",
            "null"
          ]
        },
        "effort": {
          "anyOf": [
            {
              "minLength": 1,
              "type": "string"
            },
            {
              "type": "null"
            }
          ]
        },
        "input": {
          "items": {
            "oneOf": [
              {
                "properties": {
                  "text": {
                    "type": "string"
                  },
                  "text_elements": {
                    "default": [],
                    "items": {
                      "properties": {
                        "byteRange": {
                          "allOf": [
                            {
                              "properties": {
                                "end": {
                                  "format": "uint",
                                  "minimum": 0,
                                  "type": "integer"
                                },
                                "start": {
                                  "format": "uint",
                                  "minimum": 0,
                                  "type": "integer"
                                }
                              },
                              "required": [
                                "end",
                                "start"
                              ],
                              "type": "object"
                            }
                          ]
                        },
                        "placeholder": {
                          "type": [
                            "string",
                            "null"
                          ]
                        }
                      },
                      "required": [
                        "byteRange"
                      ],
                      "type": "object"
                    },
                    "type": "array"
                  },
                  "type": {
                    "enum": [
                      "text"
                    ],
                    "type": "string"
                  }
                },
                "required": [
                  "text",
                  "type"
                ],
                "type": "object"
              },
              {
                "anyOf": [
                  {
                    "properties": {
                      "url": {
                        "type": "string"
                      }
                    },
                    "required": [
                      "url"
                    ],
                    "type": "object"
                  },
                  {
                    "properties": {
                      "fileId": {
                        "type": "string"
                      }
                    },
                    "required": [
                      "fileId"
                    ],
                    "type": "object"
                  }
                ],
                "properties": {
                  "detail": {
                    "anyOf": [
                      {
                        "enum": [
                          "auto",
                          "low",
                          "high",
                          "original"
                        ],
                        "type": "string"
                      },
                      {
                        "type": "null"
                      }
                    ],
                    "default": null
                  },
                  "type": {
                    "enum": [
                      "image"
                    ],
                    "type": "string"
                  }
                },
                "required": [
                  "type"
                ],
                "type": "object"
              },
              {
                "properties": {
                  "detail": {
                    "anyOf": [
                      {
                        "enum": [
                          "auto",
                          "low",
                          "high",
                          "original"
                        ],
                        "type": "string"
                      },
                      {
                        "type": "null"
                      }
                    ],
                    "default": null
                  },
                  "path": {
                    "type": "string"
                  },
                  "type": {
                    "enum": [
                      "localImage"
                    ],
                    "type": "string"
                  }
                },
                "required": [
                  "path",
                  "type"
                ],
                "type": "object"
              },
              {
                "anyOf": [
                  {
                    "properties": {
                      "url": {
                        "type": "string"
                      }
                    },
                    "required": [
                      "url"
                    ],
                    "type": "object"
                  },
                  {
                    "properties": {
                      "fileId": {
                        "type": "string"
                      }
                    },
                    "required": [
                      "fileId"
                    ],
                    "type": "object"
                  }
                ],
                "properties": {
                  "type": {
                    "enum": [
                      "audio"
                    ],
                    "type": "string"
                  }
                },
                "required": [
                  "type"
                ],
                "type": "object"
              },
              {
                "properties": {
                  "path": {
                    "type": "string"
                  },
                  "type": {
                    "enum": [
                      "localAudio"
                    ],
                    "type": "string"
                  }
                },
                "required": [
                  "path",
                  "type"
                ],
                "type": "object"
              },
              {
                "properties": {
                  "name": {
                    "type": "string"
                  },
                  "path": {
                    "type": "string"
                  },
                  "type": {
                    "enum": [
                      "skill"
                    ],
                    "type": "string"
                  }
                },
                "required": [
                  "name",
                  "path",
                  "type"
                ],
                "type": "object"
              },
              {
                "properties": {
                  "name": {
                    "type": "string"
                  },
                  "path": {
                    "type": "string"
                  },
                  "type": {
                    "enum": [
                      "mention"
                    ],
                    "type": "string"
                  }
                },
                "required": [
                  "name",
                  "path",
                  "type"
                ],
                "type": "object"
              }
            ]
          },
          "type": "array"
        },
        "model": {
          "type": [
            "string",
            "null"
          ]
        },
        "permissions": {
          "type": [
            "string",
            "null"
          ]
        },
        "threadId": {
          "type": "string"
        }
      },
      "required": [
        "input",
        "threadId"
      ]
    },
    "v2/TurnStartResponse.json": {
      "properties": {
        "turn": {
          "$ref": "#/definitions/Turn"
        }
      },
      "required": [
        "turn"
      ]
    },
    "v2/TurnSteerParams.json": {
      "properties": {
        "expectedTurnId": {
          "type": "string"
        },
        "input": {
          "items": {
            "oneOf": [
              {
                "properties": {
                  "text": {
                    "type": "string"
                  },
                  "text_elements": {
                    "default": [],
                    "items": {
                      "properties": {
                        "byteRange": {
                          "allOf": [
                            {
                              "properties": {
                                "end": {
                                  "format": "uint",
                                  "minimum": 0,
                                  "type": "integer"
                                },
                                "start": {
                                  "format": "uint",
                                  "minimum": 0,
                                  "type": "integer"
                                }
                              },
                              "required": [
                                "end",
                                "start"
                              ],
                              "type": "object"
                            }
                          ]
                        },
                        "placeholder": {
                          "type": [
                            "string",
                            "null"
                          ]
                        }
                      },
                      "required": [
                        "byteRange"
                      ],
                      "type": "object"
                    },
                    "type": "array"
                  },
                  "type": {
                    "enum": [
                      "text"
                    ],
                    "type": "string"
                  }
                },
                "required": [
                  "text",
                  "type"
                ],
                "type": "object"
              },
              {
                "anyOf": [
                  {
                    "properties": {
                      "url": {
                        "type": "string"
                      }
                    },
                    "required": [
                      "url"
                    ],
                    "type": "object"
                  },
                  {
                    "properties": {
                      "fileId": {
                        "type": "string"
                      }
                    },
                    "required": [
                      "fileId"
                    ],
                    "type": "object"
                  }
                ],
                "properties": {
                  "detail": {
                    "anyOf": [
                      {
                        "enum": [
                          "auto",
                          "low",
                          "high",
                          "original"
                        ],
                        "type": "string"
                      },
                      {
                        "type": "null"
                      }
                    ],
                    "default": null
                  },
                  "type": {
                    "enum": [
                      "image"
                    ],
                    "type": "string"
                  }
                },
                "required": [
                  "type"
                ],
                "type": "object"
              },
              {
                "properties": {
                  "detail": {
                    "anyOf": [
                      {
                        "enum": [
                          "auto",
                          "low",
                          "high",
                          "original"
                        ],
                        "type": "string"
                      },
                      {
                        "type": "null"
                      }
                    ],
                    "default": null
                  },
                  "path": {
                    "type": "string"
                  },
                  "type": {
                    "enum": [
                      "localImage"
                    ],
                    "type": "string"
                  }
                },
                "required": [
                  "path",
                  "type"
                ],
                "type": "object"
              },
              {
                "anyOf": [
                  {
                    "properties": {
                      "url": {
                        "type": "string"
                      }
                    },
                    "required": [
                      "url"
                    ],
                    "type": "object"
                  },
                  {
                    "properties": {
                      "fileId": {
                        "type": "string"
                      }
                    },
                    "required": [
                      "fileId"
                    ],
                    "type": "object"
                  }
                ],
                "properties": {
                  "type": {
                    "enum": [
                      "audio"
                    ],
                    "type": "string"
                  }
                },
                "required": [
                  "type"
                ],
                "type": "object"
              },
              {
                "properties": {
                  "path": {
                    "type": "string"
                  },
                  "type": {
                    "enum": [
                      "localAudio"
                    ],
                    "type": "string"
                  }
                },
                "required": [
                  "path",
                  "type"
                ],
                "type": "object"
              },
              {
                "properties": {
                  "name": {
                    "type": "string"
                  },
                  "path": {
                    "type": "string"
                  },
                  "type": {
                    "enum": [
                      "skill"
                    ],
                    "type": "string"
                  }
                },
                "required": [
                  "name",
                  "path",
                  "type"
                ],
                "type": "object"
              },
              {
                "properties": {
                  "name": {
                    "type": "string"
                  },
                  "path": {
                    "type": "string"
                  },
                  "type": {
                    "enum": [
                      "mention"
                    ],
                    "type": "string"
                  }
                },
                "required": [
                  "name",
                  "path",
                  "type"
                ],
                "type": "object"
              }
            ]
          },
          "type": "array"
        },
        "threadId": {
          "type": "string"
        }
      },
      "required": [
        "expectedTurnId",
        "input",
        "threadId"
      ]
    },
    "v2/TurnSteerResponse.json": {
      "properties": {
        "turnId": {
          "type": "string"
        }
      },
      "required": [
        "turnId"
      ]
    },
    "v2/TurnInterruptParams.json": {
      "properties": {
        "threadId": {
          "type": "string"
        },
        "turnId": {
          "type": "string"
        }
      },
      "required": [
        "threadId",
        "turnId"
      ]
    },
    "v2/TurnInterruptResponse.json": {
      "properties": {},
      "required": []
    },
    "v2/ErrorNotification.json": {
      "properties": {
        "error": {
          "$ref": "#/definitions/TurnError"
        },
        "threadId": {
          "type": "string"
        },
        "turnId": {
          "type": "string"
        },
        "willRetry": {
          "type": "boolean"
        }
      },
      "required": [
        "error",
        "threadId",
        "turnId",
        "willRetry"
      ]
    },
    "v2/ThreadStartedNotification.json": {
      "properties": {
        "thread": {
          "$ref": "#/definitions/Thread"
        }
      },
      "required": [
        "thread"
      ]
    },
    "v2/TurnStartedNotification.json": {
      "properties": {
        "threadId": {
          "type": "string"
        },
        "turn": {
          "$ref": "#/definitions/Turn"
        }
      },
      "required": [
        "threadId",
        "turn"
      ]
    },
    "v2/TurnCompletedNotification.json": {
      "properties": {
        "threadId": {
          "type": "string"
        },
        "turn": {
          "$ref": "#/definitions/Turn"
        }
      },
      "required": [
        "threadId",
        "turn"
      ]
    },
    "v2/ItemStartedNotification.json": {
      "properties": {
        "item": {
          "$ref": "#/definitions/ThreadItem"
        },
        "threadId": {
          "type": "string"
        },
        "turnId": {
          "type": "string"
        }
      },
      "required": [
        "item",
        "startedAtMs",
        "threadId",
        "turnId"
      ]
    },
    "v2/ItemCompletedNotification.json": {
      "properties": {
        "item": {
          "$ref": "#/definitions/ThreadItem"
        },
        "threadId": {
          "type": "string"
        },
        "turnId": {
          "type": "string"
        }
      },
      "required": [
        "completedAtMs",
        "item",
        "threadId",
        "turnId"
      ]
    },
    "v2/ThreadTokenUsageUpdatedNotification.json": {
      "properties": {
        "threadId": {
          "type": "string"
        },
        "tokenUsage": {
          "properties": {
            "last": {
              "properties": {
                "cacheWriteInputTokens": {
                  "default": 0,
                  "format": "int64",
                  "type": "integer"
                },
                "cachedInputTokens": {
                  "format": "int64",
                  "type": "integer"
                },
                "inputTokens": {
                  "format": "int64",
                  "type": "integer"
                },
                "outputTokens": {
                  "format": "int64",
                  "type": "integer"
                },
                "reasoningOutputTokens": {
                  "format": "int64",
                  "type": "integer"
                },
                "totalTokens": {
                  "format": "int64",
                  "type": "integer"
                }
              },
              "required": [
                "cachedInputTokens",
                "inputTokens",
                "outputTokens",
                "reasoningOutputTokens",
                "totalTokens"
              ],
              "type": "object"
            },
            "modelContextWindow": {
              "format": "int64",
              "type": [
                "integer",
                "null"
              ]
            },
            "total": {
              "properties": {
                "cacheWriteInputTokens": {
                  "default": 0,
                  "format": "int64",
                  "type": "integer"
                },
                "cachedInputTokens": {
                  "format": "int64",
                  "type": "integer"
                },
                "inputTokens": {
                  "format": "int64",
                  "type": "integer"
                },
                "outputTokens": {
                  "format": "int64",
                  "type": "integer"
                },
                "reasoningOutputTokens": {
                  "format": "int64",
                  "type": "integer"
                },
                "totalTokens": {
                  "format": "int64",
                  "type": "integer"
                }
              },
              "required": [
                "cachedInputTokens",
                "inputTokens",
                "outputTokens",
                "reasoningOutputTokens",
                "totalTokens"
              ],
              "type": "object"
            }
          },
          "required": [
            "last",
            "total"
          ],
          "type": "object"
        },
        "turnId": {
          "type": "string"
        }
      },
      "required": [
        "threadId",
        "tokenUsage",
        "turnId"
      ]
    },
    "CommandExecutionRequestApprovalParams.json": {
      "properties": {
        "additionalPermissions": {
          "anyOf": [
            {
              "$ref": "#/definitions/AdditionalPermissionProfile"
            },
            {
              "type": "null"
            }
          ]
        },
        "approvalId": {
          "type": [
            "string",
            "null"
          ]
        },
        "availableDecisions": {
          "items": {
            "$ref": "#/definitions/CommandExecutionApprovalDecision"
          },
          "type": [
            "array",
            "null"
          ]
        },
        "command": {
          "type": [
            "string",
            "null"
          ]
        },
        "commandActions": {
          "items": {
            "$ref": "#/definitions/CommandAction"
          },
          "type": [
            "array",
            "null"
          ]
        },
        "cwd": {
          "anyOf": [
            {
              "$ref": "#/definitions/LegacyAppPathString"
            },
            {
              "type": "null"
            }
          ]
        },
        "environmentId": {
          "default": null,
          "type": [
            "string",
            "null"
          ]
        },
        "itemId": {
          "type": "string"
        },
        "kind": {
          "allOf": [
            {
              "oneOf": [
                {
                  "enum": [
                    "command",
                    "writeStdin"
                  ],
                  "type": "string"
                },
                {
                  "enum": [
                    "humanCommand"
                  ],
                  "type": "string"
                }
              ]
            }
          ],
          "default": "command"
        },
        "networkApprovalContext": {
          "anyOf": [
            {
              "$ref": "#/definitions/NetworkApprovalContext"
            },
            {
              "type": "null"
            }
          ]
        },
        "proposedExecpolicyAmendment": {
          "items": {
            "type": "string"
          },
          "type": [
            "array",
            "null"
          ]
        },
        "proposedNetworkPolicyAmendments": {
          "items": {
            "$ref": "#/definitions/NetworkPolicyAmendment"
          },
          "type": [
            "array",
            "null"
          ]
        },
        "reason": {
          "type": [
            "string",
            "null"
          ]
        },
        "startedAtMs": {
          "format": "int64",
          "type": "integer"
        },
        "threadId": {
          "type": "string"
        },
        "turnId": {
          "type": "string"
        }
      },
      "required": [
        "itemId",
        "startedAtMs",
        "threadId",
        "turnId"
      ]
    },
    "CommandExecutionRequestApprovalResponse.json": {
      "properties": {
        "decision": {
          "oneOf": [
            {
              "enum": [
                "accept"
              ],
              "type": "string"
            },
            {
              "enum": [
                "acceptForSession"
              ],
              "type": "string"
            },
            {
              "additionalProperties": false,
              "properties": {
                "acceptWithExecpolicyAmendment": {
                  "properties": {
                    "execpolicy_amendment": {
                      "items": {
                        "type": "string"
                      },
                      "type": "array"
                    }
                  },
                  "required": [
                    "execpolicy_amendment"
                  ],
                  "type": "object"
                }
              },
              "required": [
                "acceptWithExecpolicyAmendment"
              ],
              "type": "object"
            },
            {
              "additionalProperties": false,
              "properties": {
                "applyNetworkPolicyAmendment": {
                  "properties": {
                    "network_policy_amendment": {
                      "properties": {
                        "action": {
                          "enum": [
                            "allow",
                            "deny"
                          ],
                          "type": "string"
                        },
                        "host": {
                          "type": "string"
                        }
                      },
                      "required": [
                        "action",
                        "host"
                      ],
                      "type": "object"
                    }
                  },
                  "required": [
                    "network_policy_amendment"
                  ],
                  "type": "object"
                }
              },
              "required": [
                "applyNetworkPolicyAmendment"
              ],
              "type": "object"
            },
            {
              "enum": [
                "decline"
              ],
              "type": "string"
            },
            {
              "enum": [
                "cancel"
              ],
              "type": "string"
            }
          ]
        }
      },
      "required": [
        "decision"
      ]
    },
    "FileChangeRequestApprovalParams.json": {
      "properties": {
        "grantRoot": {
          "type": [
            "string",
            "null"
          ]
        },
        "itemId": {
          "type": "string"
        },
        "reason": {
          "type": [
            "string",
            "null"
          ]
        },
        "startedAtMs": {
          "format": "int64",
          "type": "integer"
        },
        "threadId": {
          "type": "string"
        },
        "turnId": {
          "type": "string"
        }
      },
      "required": [
        "itemId",
        "startedAtMs",
        "threadId",
        "turnId"
      ]
    },
    "FileChangeRequestApprovalResponse.json": {
      "properties": {
        "decision": {
          "oneOf": [
            {
              "enum": [
                "accept"
              ],
              "type": "string"
            },
            {
              "enum": [
                "acceptForSession"
              ],
              "type": "string"
            },
            {
              "enum": [
                "decline"
              ],
              "type": "string"
            },
            {
              "enum": [
                "cancel"
              ],
              "type": "string"
            }
          ]
        }
      },
      "required": [
        "decision"
      ]
    },
    "PermissionsRequestApprovalResponse.json": {
      "properties": {
        "permissions": {
          "properties": {
            "fileSystem": {
              "anyOf": [
                {
                  "properties": {
                    "entries": {
                      "items": {
                        "properties": {
                          "access": {
                            "enum": [
                              "read",
                              "write",
                              "deny"
                            ],
                            "type": "string"
                          },
                          "path": {
                            "oneOf": [
                              {
                                "properties": {
                                  "path": {
                                    "type": "string"
                                  },
                                  "type": {
                                    "enum": [
                                      "path"
                                    ],
                                    "type": "string"
                                  }
                                },
                                "required": [
                                  "path",
                                  "type"
                                ],
                                "type": "object"
                              },
                              {
                                "properties": {
                                  "pattern": {
                                    "type": "string"
                                  },
                                  "type": {
                                    "enum": [
                                      "glob_pattern"
                                    ],
                                    "type": "string"
                                  }
                                },
                                "required": [
                                  "pattern",
                                  "type"
                                ],
                                "type": "object"
                              },
                              {
                                "properties": {
                                  "type": {
                                    "enum": [
                                      "special"
                                    ],
                                    "type": "string"
                                  },
                                  "value": {
                                    "oneOf": [
                                      {
                                        "properties": {
                                          "kind": {
                                            "enum": [
                                              "root"
                                            ],
                                            "type": "string"
                                          }
                                        },
                                        "required": [
                                          "kind"
                                        ],
                                        "type": "object"
                                      },
                                      {
                                        "properties": {
                                          "kind": {
                                            "enum": [
                                              "minimal"
                                            ],
                                            "type": "string"
                                          }
                                        },
                                        "required": [
                                          "kind"
                                        ],
                                        "type": "object"
                                      },
                                      {
                                        "properties": {
                                          "kind": {
                                            "enum": [
                                              "project_roots"
                                            ],
                                            "type": "string"
                                          },
                                          "subpath": {
                                            "anyOf": [
                                              {
                                                "type": "string"
                                              },
                                              {
                                                "type": "null"
                                              }
                                            ]
                                          }
                                        },
                                        "required": [
                                          "kind"
                                        ],
                                        "type": "object"
                                      },
                                      {
                                        "properties": {
                                          "kind": {
                                            "enum": [
                                              "tmpdir"
                                            ],
                                            "type": "string"
                                          }
                                        },
                                        "required": [
                                          "kind"
                                        ],
                                        "type": "object"
                                      },
                                      {
                                        "properties": {
                                          "kind": {
                                            "enum": [
                                              "slash_tmp"
                                            ],
                                            "type": "string"
                                          }
                                        },
                                        "required": [
                                          "kind"
                                        ],
                                        "type": "object"
                                      },
                                      {
                                        "properties": {
                                          "kind": {
                                            "enum": [
                                              "unknown"
                                            ],
                                            "type": "string"
                                          },
                                          "path": {
                                            "type": "string"
                                          },
                                          "subpath": {
                                            "anyOf": [
                                              {
                                                "type": "string"
                                              },
                                              {
                                                "type": "null"
                                              }
                                            ]
                                          }
                                        },
                                        "required": [
                                          "kind",
                                          "path"
                                        ],
                                        "type": "object"
                                      }
                                    ]
                                  }
                                },
                                "required": [
                                  "type",
                                  "value"
                                ],
                                "type": "object"
                              }
                            ]
                          }
                        },
                        "required": [
                          "access",
                          "path"
                        ],
                        "type": "object"
                      },
                      "type": [
                        "array",
                        "null"
                      ]
                    },
                    "globScanMaxDepth": {
                      "format": "uint",
                      "minimum": 1,
                      "type": [
                        "integer",
                        "null"
                      ]
                    },
                    "read": {
                      "items": {
                        "type": "string"
                      },
                      "type": [
                        "array",
                        "null"
                      ]
                    },
                    "write": {
                      "items": {
                        "type": "string"
                      },
                      "type": [
                        "array",
                        "null"
                      ]
                    }
                  },
                  "type": "object"
                },
                {
                  "type": "null"
                }
              ]
            },
            "network": {
              "anyOf": [
                {
                  "properties": {
                    "enabled": {
                      "type": [
                        "boolean",
                        "null"
                      ]
                    }
                  },
                  "type": "object"
                },
                {
                  "type": "null"
                }
              ]
            }
          },
          "type": "object"
        },
        "scope": {
          "allOf": [
            {
              "enum": [
                "turn",
                "session"
              ],
              "type": "string"
            }
          ],
          "default": "turn"
        }
      },
      "required": [
        "permissions"
      ]
    },
    "McpServerElicitationRequestResponse.json": {
      "properties": {
        "action": {
          "enum": [
            "accept",
            "decline",
            "cancel"
          ],
          "type": "string"
        },
        "content": {}
      },
      "required": [
        "action"
      ]
    },
    "ToolRequestUserInputResponse.json": {
      "properties": {
        "answers": {
          "additionalProperties": {
            "properties": {
              "answers": {
                "items": {
                  "type": "string"
                },
                "type": "array"
              }
            },
            "required": [
              "answers"
            ],
            "type": "object"
          },
          "type": "object"
        }
      },
      "required": [
        "answers"
      ]
    },
    "DynamicToolCallParams.json": {
      "properties": {
        "arguments": true,
        "callId": {
          "type": "string"
        },
        "namespace": {
          "type": [
            "string",
            "null"
          ]
        },
        "supportedResultFormat": {
          "anyOf": [
            {
              "enum": [
                "structuredContent"
              ],
              "type": "string"
            },
            {
              "type": "null"
            }
          ]
        },
        "threadId": {
          "type": "string"
        },
        "tool": {
          "type": "string"
        },
        "turnId": {
          "type": "string"
        }
      },
      "required": [
        "arguments",
        "callId",
        "threadId",
        "tool",
        "turnId"
      ]
    },
    "DynamicToolCallResponse.json": {
      "anyOf": [
        {
          "properties": {
            "contentItems": {
              "items": {
                "oneOf": [
                  {
                    "properties": {
                      "text": {
                        "type": "string"
                      },
                      "type": {
                        "enum": [
                          "inputText"
                        ],
                        "type": "string"
                      }
                    },
                    "required": [
                      "text",
                      "type"
                    ],
                    "type": "object"
                  },
                  {
                    "properties": {
                      "imageUrl": {
                        "type": "string"
                      },
                      "type": {
                        "enum": [
                          "inputImage"
                        ],
                        "type": "string"
                      }
                    },
                    "required": [
                      "imageUrl",
                      "type"
                    ],
                    "type": "object"
                  },
                  {
                    "properties": {
                      "audioUrl": {
                        "type": "string"
                      },
                      "type": {
                        "enum": [
                          "inputAudio"
                        ],
                        "type": "string"
                      }
                    },
                    "required": [
                      "audioUrl",
                      "type"
                    ],
                    "type": "object"
                  }
                ]
              },
              "type": "array"
            },
            "success": {
              "type": "boolean"
            }
          },
          "required": [
            "contentItems",
            "success"
          ],
          "type": "object"
        },
        {
          "properties": {
            "structuredContent": true,
            "success": {
              "type": "boolean"
            }
          },
          "required": [
            "structuredContent",
            "success"
          ],
          "type": "object"
        },
        {
          "properties": {
            "errorMessage": {
              "type": "string"
            },
            "success": {
              "const": false,
              "type": "boolean"
            }
          },
          "required": [
            "errorMessage",
            "success"
          ],
          "type": "object"
        }
      ],
      "oneOf": [
        {
          "required": [
            "contentItems"
          ]
        },
        {
          "required": [
            "structuredContent"
          ]
        },
        {
          "required": [
            "errorMessage"
          ]
        }
      ]
    }
  }
};
