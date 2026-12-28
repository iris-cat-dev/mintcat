import {open} from "@tauri-apps/plugin-dialog";
import {useEventListener} from "@/events";
import {getCurrentWindow} from "@tauri-apps/api/window";
import React, {useEffect, useState} from "react";
import {Button, Flex, Form, List} from "antd";
import {t} from "i18next";
import {CloseOutlined, FilePptOutlined, FileZipOutlined, FolderOutlined, InboxOutlined} from "@ant-design/icons";

export const LocalTab = React.forwardRef<{submit: () => string[]}>((_, ref) => {
    const [fileList, setFileList] = useState<string[]>([]);

    React.useImperativeHandle(ref, () => ({
        submit: () => fileList,
    }));

    // 推迟到确认时逐项检查文件，避免某个失效路径中断多选或被静默丢弃。
    const addPaths = (paths: string[]) => {
        setFileList(previous => [...new Set([...previous, ...paths])]);
    };

    const onSelectPathClick = async () => {
        const results = await open({
            directory: true,
            multiple: true,
        });

        if (results) addPaths(results);
    }

    const onSelectFileClick = async () => {
        const results = await open({
            filters: [{
                name: "ZIP / PAK",
                extensions: ['pak', 'zip'],
            }],
            multiple: true,
        });

        if (results) addPaths(results);
    }

    useEventListener('tauri://file-drop', event => addPaths(event.paths));

    useEffect(() => {
        const registration = getCurrentWindow().onDragDropEvent(({payload}) => {
            if (payload.type === "drop") addPaths(payload.paths);
        });
        return () => { void registration.then(unlisten => unlisten()); };
    }, []);

    return (
        <Form layout="vertical">
            <Flex gap={"small"}>
                <div className={"ant-upload-drag"}
                     style={{flex: 1}}
                     onClick={onSelectPathClick}
                >
                    <p className="app-drag-icon">
                        <FolderOutlined/>
                    </p>
                    <p className="app-drag-hint">
                        {t("Select Folder")}
                    </p>
                </div>
                <div className={"ant-upload-drag"}
                     style={{flex: 1}}
                     onClick={onSelectFileClick}
                >
                    <p className="app-drag-icon">
                        <InboxOutlined/>
                    </p>
                    <p className="app-drag-hint">
                        {t("Select File")} (.zip / .pak)
                    </p>
                </div>
            </Flex>
            <br/>
            <Form.Item label={`${t("Selected Files")} ${fileList.length}`}>
                <div className={"app-drag-list"}
                     style={{
                         height: window.innerHeight - 400,
                     }}>
                    <List size={"small"}
                          dataSource={fileList}
                          rowKey={item => item}
                          renderItem={item => (
                              <List.Item className={"app-drag-list-item"}>
                                  <Flex justify={"space-between"}
                                        gap={"small"}
                                        style={{width: "100%"}}
                                  >
                                      <Flex gap={"small"} align="center" style={{minWidth: 0}}>
                                          {/\.pak$/i.test(item) ? <FilePptOutlined/> :
                                              /\.zip$/i.test(item) ? <FileZipOutlined/> : <FolderOutlined/>}
                                          <span title={item} style={{overflowWrap: "anywhere"}}>
                                              {item.split(/[\\/]/).pop() || item}
                                          </span>
                                      </Flex>
                                      <Button variant={"text"}
                                              size={"small"}
                                              color={"red"}
                                              icon={<CloseOutlined/>}
                                              onClick={() => setFileList(list => list.filter(path => path !== item))}
                                      />
                                  </Flex>
                              </List.Item>
                          )}
                    />
                </div>
            </Form.Item>
        </Form>
    )

});

