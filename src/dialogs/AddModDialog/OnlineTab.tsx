import React, {useState, useEffect} from "react";
import {Form} from "antd";
import {t} from "i18next";
import TextArea from "antd/es/input/TextArea";
import {splitModLinks} from "@/utils/ModLinks";

export const OnlineTab = React.forwardRef<{submit: () => string[]}, {text: string}>(({text}, ref) => {
    const [url, setUrl] = useState(text);

    useEffect(() => setUrl(text), [text]);

    React.useImperativeHandle(ref, () => ({
        submit: () => splitModLinks(url),
    }));

    return (
        <Form layout="vertical">
            <Form.Item label={t("Mod Links")} required extra={t("modImport.linkHint")}>
                <TextArea value={url}
                          onChange={e => setUrl(e.target.value)}
                          placeholder="https://mod.io/g/drg/m/xxx&#10;https://modcat.top/#/modDetail?ModId=xxx&#10;https://www.nexusmods.com/deeprockgalactic/mods/123"
                          rows={8}
                />
            </Form.Item>
        </Form>
    )
});
